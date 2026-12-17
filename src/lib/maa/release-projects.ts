import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { t as listTar, x as extractTar } from 'tar'
import { Open } from 'unzipper'
import { stageAsset } from '@auto-mas/plugin-sdk/server/updates'
import type { ManagedMaaProjects } from './managed-projects.ts'
import { inspectProject } from '../../shared/maa/project.ts'

type Asset = { name: string; url: string; size: number; sha256: string; platform: string; arch: string }
const maximumDownload = 1024 ** 3
const maximumExpansion = 4 * 1024 ** 3
const assetName = /^[a-z0-9][\w .-]{0,100}\.(?:zip|tar\.gz)$/iu
export const redirectHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])

function githubRepository(raw: string) {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('ProjectInterface 未提供有效的 GitHub 仓库地址') }
  const path = /^\/([a-z\d_.-]+)\/([a-z\d_.-]+)\/?$/iu.exec(url.pathname)
  if (!path || url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) {
    throw new Error('请选择 ProjectInterface 声明的公开 GitHub 仓库')
  }
  return `${path[1]}/${path[2].replace(/\.git$/iu, '')}`
}

async function boundedJson(response: Response) {
  if (!response.ok || !response.body) throw new Error(`GitHub 发行查询失败（HTTP ${response.status}）`)
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 1024 * 1024) throw new Error('GitHub 发行记录过大')
      parts.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } finally { await reader.cancel() }
}

export async function githubProjectAssets(repository: string, load: typeof fetch = fetch, signal = AbortSignal.timeout(15_000), channel: 'stable' | 'beta' = 'stable') {
  const slug = githubRepository(repository)
  const response = await load(`https://api.github.com/repos/${slug}/releases${channel === 'beta' ? '?per_page=20' : '/latest'}`, { signal, redirect: 'error',
    headers: { Accept: 'application/vnd.github+json' } })
  const body = await boundedJson(response)
  // Beta follows the newest published release, pre-releases included. Stable only uses GitHub's own "latest".
  const latest = channel === 'beta' ? (Array.isArray(body) ? body.find(item => item && item.draft !== true) : undefined) : body
  if (typeof latest?.tag_name !== 'string' || !latest.tag_name.trim() || !Array.isArray(latest.assets)) throw new Error('GitHub 未返回可识别的发行数据')
  const tag: string = latest.tag_name
  const assets: Asset[] = []
  let excluded = 0
  for (const row of latest.assets) {
    if (!row || typeof row.name !== 'string' || !assetName.test(row.name)) continue
    const url = `https://github.com/${slug}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(row.name)}`
    const digest = typeof row.digest === 'string' ? /^sha256:([a-f\d]{64})$/iu.exec(row.digest) : undefined
    if (!digest || row.browser_download_url !== url || !Number.isSafeInteger(row.size) || row.size < 1 || row.size > maximumDownload) {
      excluded++
      continue
    }
    assets.push({ name: row.name, size: row.size, sha256: digest[1], url, platform: process.platform, arch: process.arch })
  }
  return { tag, assets, excluded }
}

export function archiveEntryPath(root: string, raw: string) {
  let path = raw.replace(/^\.\//u, '').replace(/\/$/u, '')
  if (!path) return root
  const segments = path.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[\\:\u0000-\u001f*?"<>|]|[ .]$/u.test(segment) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(segment))) throw new Error(`项目包含无效路径：${path}`)
  path = join(root, ...segments)
  return path
}

async function tarProject(file: string, root: string) {
  let size = 0
  let fileCount = 0
  let failure: Error | undefined
  const files = new Set<string>()
  await listTar({ file, strict: true, onReadEntry(entry) {
    if (failure) return
    try {
      const target = archiveEntryPath(root, entry.path).toLowerCase()
      if (entry.type === 'Directory') return
      if (!['File', 'OldFile', 'ContiguousFile'].includes(entry.type)) throw new Error('项目包含链接或特殊文件')
      if (files.has(target) || target === root.toLowerCase()) throw new Error('项目包含重复或无效文件路径')
      files.add(target)
      size += entry.size
      fileCount++
      if (!Number.isSafeInteger(size) || size > maximumExpansion || fileCount > 50_000) throw new Error('项目包解压后体积或文件数超出限制')
    } catch (error) { failure = error instanceof Error ? error : new Error(String(error)) }
  } })
  if (failure) throw failure
  await extractTar({ file, cwd: root, strict: true, preservePaths: false, noMtime: true, chmod: false,
    filter(_path, entry) { if (entry.mode !== undefined) entry.mode &= 0o755; return true } })
}

async function zipProject(file: string, root: string) {
  const { files } = await Open.file(file)
  if (files.length > 50_000) throw new Error('项目包文件数超出限制')
  let declaredTotal = 0
  const seen = new Set<string>()
  const entries = files.map(entry => {
    const target = archiveEntryPath(root, entry.path)
    const { externalFileAttributes = 0, uncompressedSize = 0 } = entry as typeof entry & { externalFileAttributes?: number; uncompressedSize?: number }
    const mode = externalFileAttributes >>> 16
    const type = mode & 0o170000
    if (type && type !== (entry.type === 'Directory' ? 0o040000 : 0o100000)) throw new Error('项目包含链接或特殊文件')
    if (seen.has(target.toLowerCase()) || target === root && entry.type !== 'Directory') throw new Error('项目包含重复或无效文件路径')
    seen.add(target.toLowerCase())
    declaredTotal += uncompressedSize
    if (!Number.isSafeInteger(declaredTotal) || declaredTotal > maximumExpansion) throw new Error('项目包解压后体积超出限制')
    return { entry, target, mode, uncompressedSize }
  })
  let size = 0
  for (const { entry, target, mode, uncompressedSize } of entries) {
    if (entry.type === 'Directory') {
      await mkdir(target, { recursive: true })
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    let read = 0
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      read += chunk.length
      size += chunk.length
      if (read > uncompressedSize || size > maximumExpansion) callback(new Error('项目包实际解压大小与记录不符'))
      else callback(null, chunk)
    } })
    await pipeline(entry.stream(), limit, createWriteStream(target, { flags: 'wx', mode: (mode || 0o644) & 0o755 }))
    if (read !== uncompressedSize) throw new Error('项目包实际解压大小与记录不符')
  }
}

export async function extractProjectArchive(file: string, directory: string) {
  if (/\.zip$/iu.test(file)) await zipProject(file, directory)
  else if (/\.tar\.gz$/iu.test(file)) await tarProject(file, directory)
  else throw new Error('请选择 .zip 或 .tar.gz 项目完整包')
  return projectRoot(directory)
}

export async function projectRoot(directory: string) {
  const hasInterface = async (path: string) => (await stat(join(path, 'interface.json')).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  }))?.isFile() === true
  if (await hasInterface(directory)) return directory
  const children = (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory())
  const candidates = (await Promise.all(children.map(async item => {
    const path = join(directory, item.name)
    return await hasInterface(path) ? path : undefined
  }))).filter(path => path !== undefined)
  if (candidates.length !== 1) throw new Error('项目包须包含唯一的顶层 interface.json')
  return candidates[0]
}

export async function inspectProjectRelease(projects: ManagedMaaProjects, id: string, signal?: AbortSignal) {
  const record = await projects.get(id)
  const preview = await inspectProject(record.path)
  const latest = await githubProjectAssets(preview.github ?? '', fetch, signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : undefined)
  return { current: preview.version, ...latest }
}

export async function installProjectRelease(projects: ManagedMaaProjects, id: string, sha256: string) {
  const record = await projects.get(id)
  const { github } = await inspectProject(record.path)
  const latest = await githubProjectAssets(github ?? '')
  const asset = latest.assets.find(item => item.sha256 === sha256)
  if (!asset) throw new Error('官方发行包不存在、已变化或缺少 SHA-256')
  const directory = await mkdtemp(join(projects.directory, '.download-'))
  try {
    const file = await stageAsset(directory, asset, (url, init) => {
      const parsed = new URL(String(url))
      if (parsed.protocol !== 'https:' || !redirectHosts.has(parsed.hostname) || parsed.username || parsed.password || parsed.port) {
        throw new Error('GitHub 项目包重定向至未认可的来源')
      }
      return fetch(parsed, init)
    })
    const unpacked = join(directory, 'project')
    await mkdir(unpacked)
    return await projects.install(id, await extractProjectArchive(file, unpacked), record.current, latest.tag)
  } finally { await rm(directory, { recursive: true, force: true }) }
}
