import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { crc32, inflateRawSync } from 'node:zlib'
import { dirname, join, relative, sep } from 'node:path'
import { archiveEntryPath } from './release-projects.ts'
import { secureGet, type Loader } from './network.ts'

/**
 * Builds the "virtual full package" of a GitHub release by downloading only the zip entries that differ from
 * the current project copy (HTTP Range). Throws RangeDeltaUnavailable for anything unexpected so the caller can
 * fall back to the full package. Entries are verified by CRC-32 only, so this is restricted to github.com assets.
 */
export class RangeDeltaUnavailable extends Error {}

type Entry = { name: string; method: number; crc: number; csize: number; usize: number; offset: number; directory: boolean; nameLength: number; extraLength: number }
const maxEntries = 50_000
const maxFetchEntries = 500
const maxFetchRatio = 0.4
const maxExpansion = 4 * 1024 ** 3
const githubHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])

async function range(url: string, load: Loader, signal: AbortSignal, header: string) {
  const { response, url: final } = await secureGet(url, load, signal, { headers: { Range: header } }, githubHosts)
  if (response.status !== 206 || !response.body) { await response.body?.cancel(); throw new RangeDeltaUnavailable('发行包服务器不支持区间下载') }
  const body = Buffer.from(await response.arrayBuffer())
  const total = Number(/\/(\d+)$/u.exec(response.headers.get('content-range') ?? '')?.[1])
  return { body, total, final: final.href }
}

function parseDirectory(buffer: Buffer, count: number): Entry[] {
  const entries: Entry[] = []
  let at = 0
  while (at + 46 <= buffer.length && buffer.readUInt32LE(at) === 0x02014b50) {
    const flags = buffer.readUInt16LE(at + 8)
    const method = buffer.readUInt16LE(at + 10)
    const crc = buffer.readUInt32LE(at + 16)
    let csize = buffer.readUInt32LE(at + 20)
    let usize = buffer.readUInt32LE(at + 24)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    const commentLength = buffer.readUInt16LE(at + 32)
    const attributes = buffer.readUInt32LE(at + 38) >>> 16
    let offset = buffer.readUInt32LE(at + 42)
    const nameStart = at + 46
    const name = buffer.toString('utf8', nameStart, nameStart + nameLength)
    if (flags & 1) throw new RangeDeltaUnavailable('发行包含加密条目')
    if (method !== 0 && method !== 8) throw new RangeDeltaUnavailable('发行包使用了不受支持的压缩方式')
    const directory = name.endsWith('/')
    const type = attributes & 0o170000
    if (type && type !== (directory ? 0o040000 : 0o100000)) throw new RangeDeltaUnavailable('发行包含链接或特殊文件')
    if (usize === 0xffffffff || csize === 0xffffffff || offset === 0xffffffff) {
      let extra = nameStart + nameLength
      const end = extra + extraLength
      while (extra + 4 <= end) {
        const id = buffer.readUInt16LE(extra)
        const size = buffer.readUInt16LE(extra + 2)
        if (id === 1) {
          let field = extra + 4
          const take = () => { const value = Number(buffer.readBigUInt64LE(field)); field += 8; return value }
          if (usize === 0xffffffff) usize = take()
          if (csize === 0xffffffff) csize = take()
          if (offset === 0xffffffff) offset = take()
        }
        extra += 4 + size
      }
    }
    if (![csize, usize, offset].every(Number.isSafeInteger)) throw new RangeDeltaUnavailable('发行包条目过大')
    entries.push({ name, method, crc, csize, usize, offset, directory, nameLength, extraLength })
    at = nameStart + nameLength + extraLength + commentLength
    if (entries.length > maxEntries) throw new RangeDeltaUnavailable('发行包文件数超出限制')
  }
  if (entries.length !== count) throw new RangeDeltaUnavailable('发行包中央目录不完整')
  return entries
}

async function localFiles(root: string, base = root, into = new Map<string, string>()) {
  for (const item of await readdir(root, { withFileTypes: true })) {
    const path = join(root, item.name)
    if (item.isDirectory()) await localFiles(path, base, into)
    else if (item.isFile()) into.set(relative(base, path).split(sep).join('/'), path)
  }
  return into
}

export async function buildFromRange(options: {
  url: string; size: number; current: string; target: string; load: Loader; signal: AbortSignal
  onProgress?: (done: number, total: number) => void
}) {
  const { url, size, load, signal } = options
  if (!/\.zip(?:\?|$)/iu.test(url)) throw new RangeDeltaUnavailable('仅 zip 发行包支持差量下载')
  const tail = await range(url, load, signal, `bytes=-${Math.min(size, 65_557)}`)
  if (tail.total !== size) throw new RangeDeltaUnavailable('发行包大小与清单不一致')
  const eocd = tail.body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) throw new RangeDeltaUnavailable('找不到发行包中央目录')
  let count = tail.body.readUInt16LE(eocd + 10)
  let directorySize = tail.body.readUInt32LE(eocd + 12)
  let directoryOffset = tail.body.readUInt32LE(eocd + 16)
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = tail.body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]), eocd)
    if (locator < 0) throw new RangeDeltaUnavailable('找不到 Zip64 目录')
    const record = Number(tail.body.readBigUInt64LE(locator + 8))
    const header = (await range(url, load, signal, `bytes=${record}-${record + 55}`)).body
    if (header.readUInt32LE(0) !== 0x06064b50) throw new RangeDeltaUnavailable('Zip64 目录无效')
    count = Number(header.readBigUInt64LE(32))
    directorySize = Number(header.readBigUInt64LE(40))
    directoryOffset = Number(header.readBigUInt64LE(48))
  }
  if (directorySize > 64 * 1024 ** 2 || directoryOffset + directorySize > size || count > maxEntries) throw new RangeDeltaUnavailable('发行包中央目录过大')
  const directoryBytes = (await range(url, load, signal, `bytes=${directoryOffset}-${directoryOffset + directorySize - 1}`)).body
  const entries = parseDirectory(directoryBytes, count)

  const marker = entries.filter(entry => /(?:^|\/)interface\.json$/u.test(entry.name))
  const roots = [...new Set(marker.map(entry => entry.name.slice(0, -'interface.json'.length)))]
  if (roots.length !== 1 || roots[0].split('/').length > 2) throw new RangeDeltaUnavailable('发行包结构无法按差量处理')
  const prefix = roots[0]
  if (entries.some(entry => !entry.name.startsWith(prefix)) || entries.some(entry => /^(?:changes\.json|payload\/|files\/)/iu.test(entry.name.slice(prefix.length)))) {
    throw new RangeDeltaUnavailable('发行包形态不适合差量下载')
  }

  const local = await localFiles(options.current)
  const reusable = new Map<string, string>()
  const changed: Entry[] = []
  let expanded = 0
  const seen = new Set<string>()
  for (const entry of entries) {
    const relativeName = entry.name.slice(prefix.length)
    if (!relativeName) continue
    const key = relativeName.toLowerCase()
    if (seen.has(key)) throw new RangeDeltaUnavailable('发行包含重复条目')
    seen.add(key)
    if (entry.directory) continue
    expanded += entry.usize
    if (expanded > maxExpansion) throw new RangeDeltaUnavailable('发行包解压后体积超出限制')
    const path = local.get(relativeName)
    if (path) {
      const bytes = await readFile(path)
      if (bytes.length === entry.usize && crc32(bytes) === entry.crc) { reusable.set(relativeName, path); continue }
    }
    changed.push(entry)
  }
  const fetchBytes = changed.reduce((sum, entry) => sum + entry.csize, 0)
  if (changed.length > maxFetchEntries || fetchBytes > size * maxFetchRatio) throw new RangeDeltaUnavailable('变化条目过多，改用完整包')

  let finalUrl = tail.final
  let done = 0
  const root = options.target
  for (const entry of entries) {
    const name = entry.name.slice(prefix.length)
    if (!name) continue
    const target = archiveEntryPath(root, name)
    if (entry.directory) { await mkdir(target, { recursive: true }); continue }
    await mkdir(dirname(target), { recursive: true })
    const same = reusable.get(name)
    if (same) { await copyFile(same, target); continue }
    signal.throwIfAborted()
    const span = 30 + entry.nameLength + entry.extraLength + 1024 + entry.csize
    let part
    try { part = await range(finalUrl, load, signal, `bytes=${entry.offset}-${Math.min(size, entry.offset + span) - 1}`) }
    catch (error) {
      if (signal.aborted) throw error
      throw error instanceof RangeDeltaUnavailable ? error : new RangeDeltaUnavailable('区间下载失败')
    }
    finalUrl = part.final
    const header = part.body
    if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw new RangeDeltaUnavailable('本地文件头无效')
    const start = 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
    const raw = header.subarray(start, start + entry.csize)
    if (raw.length !== entry.csize) throw new RangeDeltaUnavailable('条目数据不完整')
    let content: Buffer
    try { content = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: entry.usize + 1 }) }
    catch { throw new RangeDeltaUnavailable('条目解压失败') }
    if (content.length !== entry.usize || crc32(content) !== entry.crc) throw new RangeDeltaUnavailable('条目校验失败')
    await writeFile(target, content, { flag: 'wx', mode: 0o644 })
    options.onProgress?.(++done, changed.length)
  }
  return { root, reused: reusable.size, fetched: changed.length, fetchedBytes: fetchBytes }
}
