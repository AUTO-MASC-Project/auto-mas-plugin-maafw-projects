import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import { realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import { adbEnvironment } from '@auto-mas/plugin-sdk/server/emulator-managers'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import { runMaa } from './index.ts'
import { nativeWorkerSource } from './native-worker-source.ts'
import { bindNodeAgent, readNodeAgentEnvironment } from './node-agent-path.ts'
import { loadProject, planRun, type MaaRunInput } from './project.ts'

const framework = process.platform === 'win32' ? 'MaaFramework.dll' : process.platform === 'darwin' ? 'libMaaFramework.dylib' : 'libMaaFramework.so'

export async function nativeRuntimePaths(python: string | undefined, libraries: string | undefined) {
  if (!python && !libraries) return undefined
  if (!python || !libraries) throw new Error('请一并选择匹配的 Python 解释器与 MaaFramework 原生库目录')
  if (!isAbsolute(python) || !await stat(python).then(item => item.isFile(), () => false)) throw new Error('请选择有效的原生运行器 Python 可执行文件')
  if (!isAbsolute(libraries)) throw new Error('请选择 MaaFramework 原生库的绝对目录')
  const path = await realpath(libraries).catch(() => { throw new Error('MaaFramework 原生库目录不存在') })
  if (!await stat(join(path, framework)).then(item => item.isFile(), () => false)) throw new Error(`MaaFramework 原生库目录缺少 ${framework}`)
  return { nativePython: python, nativeLibraries: path }
}

async function invoke(paths: NonNullable<Awaited<ReturnType<typeof nativeRuntimePaths>>>, job: ReturnType<typeof planRun> & {
  directory: string; input: Pick<MaaRunInput, 'adbPath' | 'address' | 'windowHandle' | 'agentPython'>
} | undefined, options: RunOptions, directory: string, work: string, adbServerPort?: number) {
  const request = JSON.stringify({ nativeLibraries: paths.nativeLibraries, job })
  let version: string | undefined
  let failure: string | undefined
  const args = ['-u', '-X', 'utf8', '-c', nativeWorkerSource]
  const proc = { command: paths.nativePython, args, cwd: directory, env: { ...adbEnvironment(adbServerPort),
    TMPDIR: work, TEMP: work, TMP: work, PYTHONDONTWRITEBYTECODE: '1' } }
  const execution = { ...options, log(line: string) {
    if (line.startsWith('MAS_MAA_NATIVE_DONE ')) version = line.slice('MAS_MAA_NATIVE_DONE '.length)
    else if (line.startsWith('MAS_MAA_NATIVE_ERROR ')) failure = line.slice('MAS_MAA_NATIVE_ERROR '.length)
    else options.log(line)
  } }
  try {
    if (options.launchProcess) {
      await options.launchProcess({ ...proc, stdin: request }, execution)
    } else {
      const path = join(work, 'request.json')
      await writeFile(path, request, { flag: 'wx', mode: 0o600 })
      await runProcess({ id: 'maafw-native', adapter: 'maafw', name: 'MaaFramework 原生运行器', ...proc, args: [...args, path] }, execution)
    }
  } catch (error) {
    options.signal.throwIfAborted()
    throw new Error(failure || 'MaaFramework 原生运行器异常退出，请检查已安装的 maafw Python 绑定与原生库', { cause: error })
  }
  if (!version) throw new Error(failure || 'MaaFramework 原生运行器未返回成功结果')
  return version
}

export async function probeNativeMaa(python: string, libraries: string, files: PluginFiles) {
  const paths = (await nativeRuntimePaths(python, libraries))!
  const work = await files.work()
  try {
    const version = await invoke(paths, undefined, { signal: AbortSignal.timeout(15_000), log: () => {} }, work, work)
    return { version, ...paths }
  } finally { await rm(work, { recursive: true, force: true }) }
}

export async function runMaaSelected(input: MaaRunInput, options: RunOptions, files: PluginFiles) {
  options.signal.throwIfAborted()
  const directory = await files.data('runtime')
  const work = await files.work()
  try {
    await runProject({ ...input, projectPath: resolve(input.projectPath) }, options, directory, work)
  } finally { await rm(work, { recursive: true, force: true }) }
}

async function runProject(input: MaaRunInput, options: RunOptions, directory: string, work: string) {
  const native = await nativeRuntimePaths(input.nativePython, input.nativeLibraries)
  if (!native) return runMaa(input, options, directory, work)
  const project = await loadProject(input.projectPath)
  const plan = planRun(project, input)
  const nodeAgent = input.agentNodeRoot && await readNodeAgentEnvironment(input.agentNodeRoot, project.directory) || undefined
  const { adbPath, address, windowHandle, agentPython } = input
  await invoke(native, { ...plan, directory: project.directory, input: { adbPath, address, windowHandle, agentPython },
    agents: plan.agents.map(item => bindNodeAgent(item, project.directory, nodeAgent)),
    pretasks: plan.pretasks.map(item => bindNodeAgent(item, project.directory, nodeAgent)),
  }, options, directory, work, input.adbServerPort)
}
