import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import { withinProject } from '../../shared/maa/path-scope.ts'
import { isPythonCommand } from '../../shared/maa/process.ts'
import { loadProject, projectPath } from '../../shared/maa/project.ts'

/** Generation ids of prepared environments. */
const generationPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u

type Environment = { key: string; project: string; python: string; prepared: string }
type Invocation = { cwd: string; env: Record<string, string> }
type Sync = (command: string, args: string[], options: Invocation) => Promise<void>

export function venvPython(directory: string) {
  return process.platform === 'win32' ? join(directory, 'Scripts', 'python.exe') : join(directory, 'bin', 'python')
}

async function optionalFile(path: string, limit: number) {
  const file = await stat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return undefined
  if (!file.isFile() || file.size > limit) throw new Error('Agent 的项目描述或锁文件无法读取')
  return readFile(path)
}

async function uvProject(path: string) {
  const project = await loadProject(path)
  const root = await realpath(project.directory)
  const python = [...project.agents, ...project.pretasks].filter(command => isPythonCommand(command.executable))
  if (!python.length) throw new Error('项目未声明由 Python 启动的 Agent 或前置任务')
  const directories = new Set([root])
  for (const command of python) {
    for (const argument of command.args) {
      if (!argument.endsWith('.py') || argument.startsWith('-')) continue
      const directory = dirname(projectPath(root, argument))
      if (withinProject(root, directory)) directories.add(directory)
    }
  }
  const locked = await Promise.all([...directories].map(async directory => {
    const [definition, lock, pythonVersion] = await Promise.all([
      optionalFile(join(directory, 'pyproject.toml'), 1024 ** 2),
      optionalFile(join(directory, 'uv.lock'), 16 * 1024 ** 2),
      optionalFile(join(directory, '.python-version'), 4096),
    ])
    return definition && lock ? { definition, lock, pythonVersion, directory } : undefined
  }))
  const candidates = locked.filter(item => item !== undefined)
  if (candidates.length === 0) throw new Error('项目 Agent 目录必须包含 pyproject.toml 和 uv.lock 才能准备独立环境')
  if (candidates.length !== 1) throw new Error('项目包含多个 Python 环境，请直接指定 Agent 所用的 Python 程序')
  return candidates[0]
}

async function syncUv(command: string, args: string[], options: Invocation) {
  await runProcess({ id: 'maafw-agent-env', name: 'MaaFramework Agent', adapter: 'general', command, args, ...options }, {
    signal: AbortSignal.timeout(10 * 60_000),
    log: () => {},
  }).catch(error => { throw new Error('项目 Python 环境准备失败，请检查 uv、网络和项目锁文件', { cause: error }) })
}

export class MaaAgentEnvironments {
  private readonly dir: string
  private readonly sync: Sync
  private readonly pending = new Map<string, Promise<Environment>>()

  constructor(dataDir: string, sync: Sync = syncUv) {
    this.dir = join(dataDir, 'maafw-agent-env')
    this.sync = sync
  }

  async prepare(path: string): Promise<Environment> {
    if (!isAbsolute(path)) throw new Error('请选择项目的绝对路径')
    const project = await uvProject(path)
    const key = createHash('sha256').update(`1\0${process.platform}\0${process.arch}\0${project.directory}\0`)
      .update(project.definition).update('\0').update(project.lock).update('\0').update(project.pythonVersion ?? '').digest('hex')
    const active = this.pending.get(key)
    if (active) return active
    const work = this.build(key, project.directory)
    this.pending.set(key, work)
    try { return await work } finally { this.pending.delete(key) }
  }

  private async build(key: string, project: string): Promise<Environment> {
    const base = join(this.dir, key)
    const ready = join(base, 'ready.json')
    const previous = await readFile(ready, 'utf8').then(content => JSON.parse(content), error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (previous !== undefined) {
      const generation = previous?.generation
      if (typeof generation !== 'string' || !generationPattern.test(generation) || typeof previous?.prepared !== 'string') {
        throw new Error('Agent 环境记录已损坏')
      }
      const python = venvPython(join(base, generation, 'venv'))
      if (await stat(python).then(item => item.isFile(), () => false)) return { key, project, python, prepared: previous.prepared }
    }
    const generation = randomUUID()
    const staging = join(base, generation)
    const environment = join(staging, 'venv')
    await mkdir(staging, { recursive: true })
    const python = venvPython(environment)
    const temp = join(base, `.ready-${generation}.json`)
    let published = false
    try {
      const work = await mkdtemp(join(staging, '.work-'))
      try {
        await this.sync(process.platform === 'win32' ? 'uv.exe' : 'uv', ['sync', '--locked', '--no-install-project', '--no-dev'], {
          cwd: project,
          env: { UV_PROJECT_ENVIRONMENT: environment, UV_PYTHON_INSTALL_DIR: join(this.dir, 'interpreters'), UV_CACHE_DIR: join(this.dir, 'cache'),
            TMPDIR: work, TMP: work, TEMP: work, PYTHONDONTWRITEBYTECODE: '1' },
        })
      } finally { await rm(work, { recursive: true, force: true }) }
      if (!await stat(python).then(item => item.isFile(), () => false)) throw new Error('uv 未生成可用的项目 Python 程序')
      const prepared = new Date().toISOString()
      await writeFile(temp, JSON.stringify({ generation, prepared }), { flag: 'wx', mode: 0o600 })
      await rename(temp, ready)
      published = true
      return { key, project, python, prepared }
    } finally {
      if (!published) {
        await rm(temp, { force: true })
        await rm(staging, { recursive: true, force: true })
      }
    }
  }
}
