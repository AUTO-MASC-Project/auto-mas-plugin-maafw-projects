import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { inspectProject } from '../../shared/maa/project.ts'
import { managedProjectManifest, managedRevisionPath, projectIdPattern, readManagedProject, withinProject,
  type ManagedProjectManifest } from '../../shared/maa/managed-project-path.ts'

type ManagedProject = ManagedProjectManifest & { path: string }

export class ManagedMaaProjects {
  readonly directory: string
  private editing = new Set<string>()

  constructor(dataDir: string) { this.directory = join(dataDir, 'maafw-projects') }

  private path(id: string) {
    if (!projectIdPattern.test(id)) throw new Error('请选择有效的 MaaFramework 项目')
    return join(this.directory, id)
  }

  async get(id: string): Promise<ManagedProject> {
    const path = this.path(id)
    const record = await readManagedProject(path)
    if (!record || record.id !== id) throw new Error('MaaFramework 项目不存在')
    return { ...record, path }
  }

  async list() {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const projects = await Promise.all(entries.filter(entry => entry.isDirectory() && projectIdPattern.test(entry.name)).map(async entry => {
      const path = this.path(entry.name)
      const record = await readManagedProject(path)
      return record ? { ...record, path } : undefined
    }))
    return projects.filter(project => project !== undefined).sort((a, b) => a.label.localeCompare(b.label))
  }

  async importFrom(path: string) {
    if (!isAbsolute(path)) throw new Error('请选择 MaaFramework 项目的绝对路径')
    const source = await realpath(path)
    await mkdir(this.directory, { recursive: true })
    const managedRoot = await realpath(this.directory)
    if (withinProject(source, managedRoot) || withinProject(managedRoot, source)) throw new Error('请从托管项目目录之外导入')
    if (!(await lstat(source)).isDirectory()) throw new Error('请选择含 interface.json 的项目目录')
    const preview = await inspectProject(source)
    const id = randomUUID()
    const record: ManagedProjectManifest = { schema: 1, id, name: preview.name, label: preview.label, source, current: '', revisions: [] }
    return this.copyRevision(record)
  }

  async sync(id: string) {
    return this.edit(id, async record => this.copyRevision(record))
  }

  async install(id: string, source: string, expectedCurrent: string, expectedVersion: string) {
    return this.edit(id, async record => {
      if (record.current !== expectedCurrent) throw new Error('项目版本已变化，请重新检查更新')
      return this.copyRevision(record, source, expectedVersion)
    })
  }

  async restore(id: string, revision: string) {
    return this.edit(id, async record => {
      if (!record.revisions.some(item => item.id === revision)) throw new Error('MaaFramework 项目历史版本不存在')
      const restored = await inspectProject(await managedRevisionPath(record.path, revision))
      if (restored.name !== record.name) throw new Error('历史副本的项目标识已变化')
      const next = { ...record, label: restored.label, current: revision }
      await this.writeManifest(next)
      return next
    })
  }

  /** Deletes a project copy and every revision. Scripts still pointing at it fail until another path is chosen. */
  async remove(id: string) {
    return this.editUnder(id, async record => { await rm(record.path, { recursive: true, force: true }) })
  }

  /** Keeps the current revision and the newest others, deletes the rest. Returns how many were removed. */
  async prune(id: string, keep: number) {
    if (!Number.isInteger(keep) || keep < 1 || keep > 50) throw new Error('保留版本数必须是 1 到 50 的整数')
    return this.edit<ManagedProject & { removed: number }>(id, async record => {
      const kept = new Set([record.current, ...record.revisions.filter(item => item.id !== record.current).slice(-(keep - 1)).map(item => item.id)])
      const dropped = record.revisions.filter(item => !kept.has(item.id))
      const next = { ...record, revisions: record.revisions.filter(item => kept.has(item.id)) }
      await this.writeManifest(next)
      for (const item of dropped) await rm(await managedRevisionPath(record.path, item.id), { recursive: true, force: true })
      return Object.assign(next, { removed: dropped.length }) as ManagedProject & { removed: number }
    })
  }

  private async editUnder(id: string, action: (record: ManagedProject) => Promise<void>) {
    if (this.editing.has(id)) throw new Error('项目正在同步或恢复')
    this.editing.add(id)
    try { await action(await this.get(id)) } finally { this.editing.delete(id) }
  }

  private async edit<T extends ManagedProject = ManagedProject>(id: string, action: (record: ManagedProject) => Promise<T>) {
    if (this.editing.has(id)) throw new Error('项目正在同步或恢复')
    this.editing.add(id)
    try { return await action(await this.get(id)) } finally { this.editing.delete(id) }
  }

  private async copyRevision(record: ManagedProjectManifest, sourceDirectory = record.source, expectedVersion?: string) {
    const path = this.path(record.id)
    const revisions = join(path, 'revisions')
    await mkdir(revisions, { recursive: true })
    const revision = { id: randomUUID(), created: new Date().toISOString() }
    const staging = join(revisions, `.pending-${revision.id}`)
    const release = join(revisions, revision.id)
    let transferred = false
    try {
      await cp(sourceDirectory, staging, { recursive: true, errorOnExist: true, force: false, filter: async source => {
        if (source !== sourceDirectory && basename(source) === '.git') return false
        const item = await lstat(source)
        if (!item.isFile() && !item.isDirectory()) throw new Error('MaaFramework 项目含符号链接或其他特殊文件，无法复制')
        return true
      } })
      if (await readManagedProject(staging)) throw new Error('同步来源包含另一个托管项目记录')
      const preview = await inspectProject(staging)
      if (preview.name !== record.name) throw new Error('来源目录的项目标识已变化')
      if (expectedVersion && preview.version?.replace(/^v/u, '') !== expectedVersion.replace(/^v/u, '')) {
        throw new Error('MaaFramework 项目包版本与所选发行版本不一致')
      }
      await rename(staging, release)
      transferred = true
      const next = { ...record, path, label: preview.label, current: revision.id,
        revisions: [...record.revisions, { ...revision, version: preview.version }] }
      await this.writeManifest(next)
      return next
    } finally {
      if (!transferred) await rm(staging, { recursive: true, force: true })
    }
  }

  private async writeManifest(record: ManagedProject) {
    const { path, ...manifest } = record
    const target = join(path, managedProjectManifest)
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    try { await rename(temporary, target) }
    finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  }
}
