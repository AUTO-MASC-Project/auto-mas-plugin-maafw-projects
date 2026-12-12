import { cp, mkdtemp, readFile, rm, mkdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { inspectProject } from '../../shared/maa/project.ts'
import { managedRevisionPath, readManagedProject } from '../../shared/maa/managed-project-path.ts'
import type { MaaProjectsService, MaaUpdateOptions, MaaUpdateProgress, MaaUpdateResult } from './auto-update-api.ts'
import type { ManagedMaaProjects } from './managed-projects.ts'
import { mirrorLatest } from './mirror-chyan.ts'
import { downloadVerified, proxyFetch, redact } from './network.ts'
import { RangeDeltaUnavailable, buildFromRange } from './range-delta.ts'
import { archiveEntryPath, extractProjectArchive, githubProjectAssets } from './release-projects.ts'

const maximumDownload = 1024 ** 3

type Version = { core: number[]; pre: string[] }

function parseVersion(raw: string | undefined): Version | undefined {
  const match = /^v?(\d+(?:\.\d+)*)(?:-([0-9a-z.-]+))?(?:\+.*)?$/iu.exec((raw ?? '').trim())
  return match ? { core: match[1].split('.').map(Number), pre: match[2]?.split('.') ?? [] } : undefined
}

/** Positive when `left` is newer than `right`. Unparseable versions compare as equal text only. */
export function compareVersions(left: string | undefined, right: string | undefined): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return (left ?? '').replace(/^v/iu, '') === (right ?? '').replace(/^v/iu, '') ? 0 : 1
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference) return Math.sign(difference)
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numeric = /^\d+$/u.test(x) && /^\d+$/u.test(y)
    return numeric ? Math.sign(Number(x) - Number(y)) : x < y ? -1 : 1
  }
  return 0
}

function pickAsset<T extends { name: string }>(assets: T[]): T {
  if (assets.length === 1) return assets[0]
  const os = process.platform === 'win32' ? /win/iu : process.platform === 'darwin' ? /mac|darwin|osx/iu : /linux/iu
  const arch = process.arch === 'arm64' ? /arm64|aarch64/iu : /x64|x86[_-]64|amd64/iu
  const others = [/win/iu, /mac|darwin|osx/iu, /linux/iu].filter(pattern => pattern.source !== os.source)
  const scored = assets.map(asset => ({ asset, score: (os.test(asset.name) ? 2 : 0) + (arch.test(asset.name) ? 1 : 0) - (others.some(p => p.test(asset.name)) && !os.test(asset.name) ? 4 : 0) }))
    .sort((x, y) => y.score - x.score)
  if (!scored.length || scored[0].score <= 0 || scored[0].score === scored[1]?.score) throw new Error('无法确定适用于当前系统的发行包，请在项目管理中手动选择')
  return scored[0].asset
}

async function interfaceMeta(directory: string) {
  const document = parseJsonc(await readFile(join(directory, 'interface.json'), 'utf8').then(text => text.replace(/^﻿/u, ''))) as Record<string, unknown> | undefined
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
  return { rid: text(document?.mirrorchyan_rid), github: text(document?.github) }
}

/** Applies a Mirror Chyan incremental package (`changes.json` + changed files) on top of the current copy. */
async function applyIncremental(current: string, packageRoot: string, target: string) {
  const changes = parseJsonc(await readFile(join(packageRoot, 'changes.json'), 'utf8').catch(() => '')) as Record<string, unknown> | undefined
  if (!changes || typeof changes !== 'object') return undefined
  const deleted = Array.isArray(changes.deleted) ? changes.deleted : changes.deleted && typeof changes.deleted === 'object' ? Object.keys(changes.deleted) : []
  if (deleted.some(item => typeof item !== 'string')) return undefined
  await cp(current, target, { recursive: true, errorOnExist: true, force: false })
  for (const item of deleted as string[]) await rm(archiveEntryPath(target, item.replace(/\\/gu, '/')), { recursive: true, force: true })
  await cp(packageRoot, target, { recursive: true, force: true, filter: source => !/[\\/]changes\.json$/u.test(source) })
  return target
}

export type UpdateContext = { projects: ManagedMaaProjects }

async function resolveProject(projects: ManagedMaaProjects, reference: string) {
  const value = reference.trim()
  if (!value) throw new Error('请选择托管项目')
  if (!isAbsolute(value)) return projects.get(value)
  const record = await readManagedProject(resolve(value))
  if (!record) throw new Error('该目录不是托管的 MaaFramework 项目副本')
  return projects.get(record.id)
}

type Plan = {
  from?: string; to: string; source: MaaUpdateOptions['source']; cdkProblem?: string; available: boolean
  install?: (directory: string, progress: (value: MaaUpdateProgress) => void) => Promise<{ root: string; packageType: 'full' | 'incremental' }>
  reason?: string
}

async function plan(projects: ManagedMaaProjects, id: string, options: MaaUpdateOptions, progress: (value: MaaUpdateProgress) => void, forInstall: boolean): Promise<Plan & { record: Awaited<ReturnType<ManagedMaaProjects['get']>> }> {
  const signal = options.signal ?? AbortSignal.timeout(900_000)
  const record = await projects.get(id)
  const currentPath = await managedRevisionPath(record.path, record.current)
  const from = (await inspectProject(currentPath)).version
  const meta = await interfaceMeta(currentPath)
  const channel = options.channel ?? 'stable'
  const incremental = options.packageMode === 'incremental'
  const load = await proxyFetch(options.proxy)
  const secret = options.cdk
  progress({ stage: 'check', message: options.source === 'mirrorchyan' ? '正在查询 Mirror酱' : '正在查询 GitHub 发行' })
  try {
    if (options.source === 'mirrorchyan') {
      if (!meta.rid) throw new Error('该项目的 interface.json 未声明 mirrorchyan_rid，无法使用 Mirror酱')
      const rid = meta.rid
      const query = (cdk: string | undefined, wantDelta: boolean) => mirrorLatest(rid, { channel, cdk, currentVersion: wantDelta ? from : undefined, load, signal })
      const probe = await query(options.cdk, incremental && !!from)
      const available = compareVersions(probe.version, from) > 0
      if (!forInstall || !available) return { record, from, to: probe.version, source: 'mirrorchyan', available, cdkProblem: probe.cdkProblem, reason: available ? undefined : '已是最新版本' }
      if (!options.cdk) throw new Error('使用 Mirror酱下载需要填写 CDK')
      if (probe.cdkProblem) throw new Error(`Mirror酱 CDK 不可用：${probe.cdkProblem}`)
      if (!probe.url || !probe.sha256) throw new Error('Mirror酱未返回可校验的下载地址')
      const release = probe
      return { record, from, to: release.version, source: 'mirrorchyan', available, install: async (directory, report) => {
        const name = (/\.(zip|tar\.gz)(?:$|\?)/iu.exec(new URL(release.url!).pathname + '?')?.[1] ?? 'zip').toLowerCase() === 'zip' ? 'package.zip' : 'package.tar.gz'
        report({ stage: 'download', message: `正在下载 ${release.packageType === 'incremental' ? '增量包' : '完整包'}` })
        const file = await downloadVerified(release.url!, directory, name, { sha256: release.sha256!, size: release.size, maxBytes: maximumDownload, load, signal,
          onBytes: (current, total) => report({ stage: 'download', message: '正在下载', current, total }) })
        const unpacked = join(directory, 'project')
        await mkdir(unpacked)
        report({ stage: 'extract', message: '正在解压' })
        if (release.packageType === 'incremental') {
          const raw = join(directory, 'incremental')
          await mkdir(raw)
          await extractProjectArchive(file, raw).catch(() => undefined)
          const merged = await applyIncremental(currentPath, raw, join(directory, 'merged')).catch(() => undefined)
          if (merged) return { root: merged, packageType: 'incremental' as const }
          report({ stage: 'delta', message: '增量包无法应用，改下完整包' })
          const full = await query(options.cdk, false)
          if (!full.url || !full.sha256) throw new Error('Mirror酱未返回完整包地址')
          const again = await downloadVerified(full.url, directory, 'full.' + name.split('.').slice(1).join('.'), { sha256: full.sha256, size: full.size, maxBytes: maximumDownload, load, signal,
            onBytes: (current, total) => report({ stage: 'download', message: '正在下载完整包', current, total }) })
          return { root: await extractProjectArchive(again, unpacked), packageType: 'full' as const }
        }
        return { root: await extractProjectArchive(file, unpacked), packageType: 'full' as const }
      } }
    }

    const repository = meta.github ?? (await inspectProject(currentPath)).github
    const latest = await githubProjectAssets(repository ?? '', load, signal, channel)
    const available = compareVersions(latest.tag, from) > 0
    if (!forInstall || !available) return { record, from, to: latest.tag, source: 'github', available, reason: available ? undefined : '已是最新版本' }
    const asset = pickAsset(latest.assets)
    return { record, from, to: latest.tag, source: 'github', available, install: async (directory, report) => {
      if (incremental && /\.zip$/iu.test(asset.name)) {
        report({ stage: 'delta', message: '正在比对发行包，仅下载变化的文件' })
        const target = join(directory, 'delta')
        await mkdir(target)
        try {
          const built = await buildFromRange({ url: asset.url, size: asset.size, current: currentPath, target, load, signal,
            onProgress: (done, total) => report({ stage: 'delta', message: '正在取回变化的文件', current: done, total }) })
          return { root: await projectRootOf(built.root), packageType: 'incremental' as const }
        } catch (error) {
          if (!(error instanceof RangeDeltaUnavailable)) throw error
          report({ stage: 'delta', message: `差量下载不可用（${error.message}），改下完整包` })
          await rm(target, { recursive: true, force: true })
        }
      }
      report({ stage: 'download', message: `正在下载 ${asset.name}` })
      const file = await downloadVerified(asset.url, directory, asset.name, { sha256: asset.sha256, size: asset.size, maxBytes: maximumDownload, load, signal,
        hosts: new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']),
        onBytes: (current, total) => report({ stage: 'download', message: '正在下载', current, total }) })
      const unpacked = join(directory, 'project')
      await mkdir(unpacked)
      report({ stage: 'extract', message: '正在解压' })
      return { root: await extractProjectArchive(file, unpacked), packageType: 'full' as const }
    } }
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : String(error), secret, options.proxy))
  }
}

async function projectRootOf(directory: string) {
  const { projectRoot } = await import('./release-projects.ts')
  return projectRoot(directory)
}

export async function checkManagedProject(projects: ManagedMaaProjects, reference: string, options: MaaUpdateOptions) {
  const { id } = await resolveProject(projects, reference)
  const result = await plan(projects, id, options, options.onProgress ?? (() => undefined), false)
  return { updated: false, from: result.from, to: result.to, latest: result.to, source: result.source, available: result.available,
    reason: result.reason, cdkProblem: result.cdkProblem }
}

/** Checks for a newer release of a managed project and installs it as a new revision when there is one. */
export async function updateManagedProject(projects: ManagedMaaProjects, reference: string, options: MaaUpdateOptions): Promise<MaaUpdateResult> {
  const progress = options.onProgress ?? (() => undefined)
  const { id } = await resolveProject(projects, reference)
  const result = await plan(projects, id, options, progress, true)
  if (!result.install) return { updated: false, from: result.from, to: result.to, source: result.source, reason: result.reason, cdkProblem: result.cdkProblem }
  const directory = await mkdtemp(join(projects.directory, '.download-'))
  try {
    const built = await result.install(directory, progress)
    progress({ stage: 'install', message: '正在安装新版本' })
    await projects.install(id, built.root, result.record.current, result.to)
    progress({ stage: 'done', message: `已更新到 ${result.to}` })
    return { updated: true, from: result.from, to: result.to, source: result.source, packageType: built.packageType }
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : String(error), options.cdk, options.proxy))
  } finally { await rm(directory, { recursive: true, force: true }) }
}

export function createProjectsService(projects: ManagedMaaProjects): MaaProjectsService {
  return {
    update: (path, options) => updateManagedProject(projects, path, options),
    check: (path, options) => checkManagedProject(projects, path, options),
  }
}

