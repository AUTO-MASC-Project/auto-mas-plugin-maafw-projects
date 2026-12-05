import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import { withinProject } from '../../shared/maa/managed-project-path.ts'
import { nodeAgentLock, nodeAgentManifest } from '../../shared/maa/node-agent-path.ts'
import { isNodeCommand } from '../../shared/maa/process.ts'
import { loadProject, projectPath } from '../../shared/maa/project.ts'

const skipped = new Set(['.git', 'node_modules', '.venv', nodeAgentManifest])

async function nodeTools() {
  const windows = process.platform === 'win32'
  const paths = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"|"$/gu, '')).filter(isAbsolute)
  async function find(entries: string[]) {
    for (const entry of entries) {
      if (await stat(entry).then(info => info.isFile(), () => false)) return realpath(entry)
    }
  }
  const node = await find(paths.map(path => join(path, windows ? 'node.exe' : 'node')))
  if (!node) throw new Error('请在后端主机安装 Node.js 和 npm 以准备 Agent 环境')
  const npmCli = await find([
    join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    resolve(dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ...paths.map(path => join(path, 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ])
  if (!npmCli && windows) throw new Error('无法找到系统 npm 命令，请检查 Node.js 安装')
  return { node, command: npmCli ? node : 'npm', args: npmCli ? [npmCli] : [] }
}

async function packageForProject(path: string) {
  const project = await loadProject(path)
  const root = await realpath(project.directory)
  const commands = [...project.agents, ...project.pretasks].filter(item => isNodeCommand(item.executable))
  if (!commands.length) throw new Error('项目未声明由 Node.js 启动的 Agent 或前置任务')
  const directories = new Set([root])
  for (const command of commands) {
    for (const argument of command.args) {
      if (argument.startsWith('-') || !/\.[cm]?js$/iu.test(argument)) continue
      const script = projectPath(root, argument)
      if (!withinProject(root, script)) continue
      for (let directory = dirname(script); withinProject(root, directory); directory = dirname(directory)) {
        directories.add(directory)
        if (directory === root) break
      }
    }
  }
  const packages = (await Promise.all([...directories].map(async directory => {
    const realDirectory = await realpath(directory).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!realDirectory || !withinProject(root, realDirectory)) return
    const lock = await nodeAgentLock(realDirectory)
    return lock ? { packageRoot: relative(root, realDirectory), lock } : undefined
  }))).filter(item => item !== undefined)
  if (!packages.length) throw new Error('Node Agent 项目需要 package.json 和 package-lock.json')
  if (packages.length > 1) throw new Error('项目包含多个 npm 锁文件，无法选择同一个 Node Agent 环境')
  return { source: root, ...packages[0] }
}

export class MaaNodeAgentEnvironments {
  private readonly directory: string
  private readonly preparing = new Set<string>()

  constructor(dataDir: string) {
    this.directory = resolve(dataDir, 'maafw-node-agent-env')
  }

  async prepare(path: string) {
    if (!isAbsolute(path)) throw new Error('请选择项目的绝对路径')
    const { source, packageRoot, lock } = await packageForProject(path)
    if (this.preparing.has(source)) throw new Error('此项目的 Node Agent 环境正在准备')
    this.preparing.add(source)
    try { return await this.copyAndInstall(source, packageRoot, lock) }
    finally { this.preparing.delete(source) }
  }

  private async copyAndInstall(source: string, packageRoot: string, lock: string) {
    const tools = await nodeTools()
    await mkdir(this.directory, { recursive: true })
    const base = await realpath(this.directory)
    if (withinProject(source, base) || withinProject(base, source)) throw new Error('请选择 Node Agent 环境目录以外的项目')
    const id = randomUUID()
    const directory = join(base, id)
    const ready = join(directory, nodeAgentManifest)
    const temporary = `${ready}.tmp`
    let published = false
    try {
      await cp(source, directory, { recursive: true, errorOnExist: true, force: false, filter: async path => {
        if (path !== source && skipped.has(basename(path))) return false
        const entry = await lstat(path)
        if (!entry.isFile() && !entry.isDirectory()) throw new Error('Node Agent 项目含链接或其他特殊文件，无法复制')
        return true
      } })
      const cwd = join(directory, packageRoot)
      if (await nodeAgentLock(cwd) !== lock) throw new Error('复制时 Node Agent 锁文件已变化，请重试')
      const work = await mkdtemp(join(base, '.npm-'))
      try {
        await runProcess({
          id: 'maafw-node-agent-env', name: 'MaaFramework Node Agent', adapter: 'general',
          command: tools.command, args: [...tools.args, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
          cwd, env: { npm_config_cache: join(base, 'cache'), TMPDIR: work, TEMP: work, TMP: work },
        }, { signal: AbortSignal.timeout(10 * 60_000), log: () => {} }).catch(error => {
          throw new Error('Node Agent npm ci 失败，请检查项目锁文件与 npm 来源', { cause: error })
        })
      } finally { await rm(work, { recursive: true, force: true }) }
      const prepared = new Date().toISOString()
      // npm may create Windows junctions that embed the final installation path.
      await writeFile(temporary, JSON.stringify({ schema: 1, source, packageRoot, lock, node: tools.node, prepared }), {
        flag: 'wx', mode: 0o600,
      })
      await rename(temporary, ready)
      published = true
      return { source, node: tools.node, directory, prepared }
    } finally {
      if (!published) await rm(directory, { recursive: true, force: true })
    }
  }
}
