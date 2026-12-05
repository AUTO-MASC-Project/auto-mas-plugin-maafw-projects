import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

export const managedProjectManifest = '.automasc-maafw.json'
export const projectIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u

export type ProjectRevision = { id: string; version?: string; created: string }
export type ManagedProjectManifest = {
  schema: 1; id: string; name: string; label: string; source: string; current: string; revisions: ProjectRevision[]
}

export function withinProject(root: string, path: string) {
  const displacement = relative(root, path)
  return !isAbsolute(displacement) && displacement !== '..' && !displacement.startsWith(`..${sep}`)
}

export async function readManagedProject(root: string): Promise<ManagedProjectManifest | undefined> {
  const source = await readFile(join(root, managedProjectManifest), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (source === undefined) return undefined
  const record: Partial<ManagedProjectManifest> = JSON.parse(source)
  if (record?.schema !== 1 || typeof record.id !== 'string' || !projectIdPattern.test(record.id) ||
    typeof record.name !== 'string' || typeof record.label !== 'string' || typeof record.source !== 'string' || !isAbsolute(record.source) ||
    typeof record.current !== 'string' || !Array.isArray(record.revisions) || !record.revisions.some(item => item?.id === record.current) ||
    record.revisions.some(item => !item || typeof item.id !== 'string' || !projectIdPattern.test(item.id) || typeof item.created !== 'string')) {
    throw new Error('MaaFramework 项目记录有误，请检查副本目录')
  }
  return record as ManagedProjectManifest
}

export async function managedRevisionPath(root: string, revision: string) {
  if (!projectIdPattern.test(revision)) throw new Error('MaaFramework 项目版本标识无效')
  const canonicalRoot = await realpath(root)
  const selected = await realpath(join(root, 'revisions', revision))
  if (!withinProject(canonicalRoot, selected) || selected === canonicalRoot) throw new Error('MaaFramework 项目版本目录超出项目范围')
  return selected
}
