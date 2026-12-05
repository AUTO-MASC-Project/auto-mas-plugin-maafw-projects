import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { withinProject } from './managed-project-path.ts'
import { isNodeCommand } from './process.ts'

export const nodeAgentManifest = '.automasc-maafw-node-agent.json'
export type NodeAgentEnvironment = { node: string; directory: string }

export async function nodeAgentLock(path: string) {
  async function read(file: string, limit: number) {
    const name = join(path, file)
    const info = await lstat(name).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!info) return undefined
    if (!info.isFile() || info.size > limit) throw new Error('Node Agent 的描述文件或 npm 锁文件无法读取')
    return readFile(name)
  }
  const [definition, lock] = await Promise.all([
    read('package.json', 1024 ** 2),
    read('package-lock.json', 16 * 1024 ** 2),
  ])
  return definition && lock
    ? createHash('sha256').update(definition).update('\0').update(lock).digest('hex')
    : undefined
}

export async function readNodeAgentEnvironment(path: string, projectDirectory: string): Promise<NodeAgentEnvironment> {
  if (!isAbsolute(path)) throw new Error('请选择已准备的 Node Agent 环境绝对目录')
  const directory = await realpath(path).catch(() => { throw new Error('Node Agent 环境目录不存在') })
  const record = await readFile(join(directory, nodeAgentManifest), 'utf8').then(JSON.parse, () => undefined)
  if (record?.schema !== 1 || typeof record.source !== 'string' || typeof record.packageRoot !== 'string' ||
    typeof record.lock !== 'string' || typeof record.node !== 'string' || !isAbsolute(record.node)) {
    throw new Error('请选择在项目管理中准备的 Node Agent 环境')
  }
  const source = await realpath(projectDirectory)
  if (record.source !== source) throw new Error('Node Agent 环境属于不同项目或版本，请为当前版本重新准备')
  const packageDir = resolve(source, record.packageRoot)
  if (!withinProject(source, packageDir) || await nodeAgentLock(packageDir) !== record.lock) {
    throw new Error('Node Agent 锁文件已变化，请重新准备环境')
  }
  if (!await stat(record.node).then(info => info.isFile(), () => false)) throw new Error('Node Agent 的 Node.js 解释器已失效，请重新准备环境')
  return { node: record.node, directory }
}

export function bindNodeAgent<T extends { executable: string; args: string[] }>(command: T, projectDirectory: string, env?: NodeAgentEnvironment) {
  if (!env || !isNodeCommand(command.executable)) return { ...command, directory: projectDirectory }
  const args = command.args.map(arg => isAbsolute(arg) && withinProject(projectDirectory, arg)
    ? join(env.directory, relative(projectDirectory, arg)) : arg)
  return { ...command, executable: env.node, args, directory: env.directory }
}
