import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'
import { errorText, mapRunLogger, runLogger } from '@auto-mas/plugin-sdk/server/logging'
import type { GameDay } from '@auto-mas/plugin-sdk/server/game-clock'
import { realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'
import { adbEnvironment } from '@auto-mas/plugin-sdk/server/environment'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import { runMaa } from './index.ts'
import { nativeWorkerSource } from './native-worker-source.ts'
import { bindNodeAgent, readNodeAgentEnvironment } from './node-agent-path.ts'
import { loadProject, planRun, type MaaRunInput } from './project.ts'
import { loadPeriodRecords, markPeriodDone, readPeriodTasks, savePeriodRecords, splitPeriodTasks, type PeriodTasks } from './period.ts'
import { formatTaskMark, parseTaskMark } from './run-report.ts'
import { passwordInputs, redact, revealOptions } from './secrets.ts'
import { workerLog } from './worker-log.ts'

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
  directory: string; input: Pick<MaaRunInput, 'adbPath' | 'address' | 'windowHandle' | 'agentPython' | 'adbScreencap' | 'adbInput' | 'win32Screencap' | 'win32Mouse' | 'win32Keyboard'>
} | undefined, options: RunOptions, directory: string, work: string, adbServerPort?: number) {
  const request = JSON.stringify({ nativeLibraries: paths.nativeLibraries, job })
  let version: string | undefined
  let failure: string | undefined
  const args = ['-u', '-X', 'utf8', '-c', nativeWorkerSource]
  const proc = { command: paths.nativePython, args, cwd: directory, env: { ...adbEnvironment(adbServerPort),
    TMPDIR: work, TEMP: work, TMP: work, PYTHONDONTWRITEBYTECODE: '1' } }
  const log = workerLog(options)
  const execution = { ...options, log(line: string) {
    if (line.startsWith('MAS_MAA_NATIVE_DONE ')) version = line.slice('MAS_MAA_NATIVE_DONE '.length)
    else if (line.startsWith('MAS_MAA_NATIVE_ERROR ')) failure = line.slice('MAS_MAA_NATIVE_ERROR '.length)
    else log(line)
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

export type MaaRunScope = {
  /** Keeps per account records apart, for example the account id. */
  id: string
  periodTasks?: PeriodTasks
  /** The run's game day (`script.day`), which decides the daily, weekly and monthly periods. */
  day: GameDay
}

function scopeDirectory(id: string) {
  return `period/${id.replace(/[^\w.-]/gu, '_').slice(0, 80) || 'default'}`
}

export async function runMaaSelected(input: MaaRunInput, options: RunOptions, files: PluginFiles, scope?: MaaRunScope) {
  options.signal.throwIfAborted()
  const directory = await files.data('runtime')
  const work = await files.work()
  const revealed = new Set<string>()
  const safeLog = (line: string) => options.log(redact(line, revealed))
  const logger = mapRunLogger(runLogger(options), line => redact(line, revealed))
  let wrapped: RunOptions = { ...options, log: safeLog, logger }
  try {
    let current: MaaRunInput = { ...input, lenient: true, projectPath: resolve(input.projectPath) }
    const project = await loadProject(current.projectPath)
    const passwords = passwordInputs((Array.from((project as unknown as { options: Map<string, { inputs?: unknown }> }).options.entries()))
      .map(([name, option]) => ({ name, inputs: Array.isArray(option.inputs) ? option.inputs as { name: string; password?: boolean }[] : [] })))
    const limits = scope?.periodTasks ?? readPeriodTasks(undefined)
    const restricted = limits.daily.length + limits.weekly.length + limits.monthly.length > 0
    let ids = new Map<string, string>()
    const records = restricted && scope ? await loadPeriodRecords(await files.data(scopeDirectory(scope.id))) : undefined
    const plan = planRun(project, current)
    if (records && scope) {
      const { run, skipped } = splitPeriodTasks(plan.tasks.map(task => ({ name: task.origin, task })), limits, records, scope.day)
      for (const item of skipped) safeLog(formatTaskMark({ s: 'skip', id: item.task.task.name, l: item.task.task.label, m: item.reason, k: 'period' }))
      if (!run.length) {
        logger.info('今天要做的周期任务都已完成，本次不再运行')
        return
      }
      if (skipped.length) {
        const keep = run.map(item => item.task)
        current = current.taskQueue ? { ...current, taskQueue: keep.map(task => task.instance ?? { name: task.name }), requiredOptions: undefined }
          : { ...current, tasks: keep.map(task => task.name), requiredOptions: undefined }
      }
    }
    if (records && scope) {
      const final = planRun(project, current)
      ids = new Map(final.tasks.map((task, index) => [`${index + 1}.${task.name}`, task.origin]))
      const dir = await files.data(scopeDirectory(scope.id))
      let saving = Promise.resolve()
      wrapped = { ...wrapped, log(line: string) {
        safeLog(line)
        const mark = parseTaskMark(line)
        const origin = mark?.s === 'done' ? ids.get(mark.id) : undefined
        if (origin && markPeriodDone(records, limits, origin, scope.day)) saving = saving.then(() => savePeriodRecords(dir, records))
          .catch(error => logger.warn(`保存周期任务的完成记录失败，这些任务下次可能重复运行：${errorText(error)}`))
      } }
      try { await runProject(await reveal(current, files, passwords, revealed), wrapped, directory, work) } finally { await saving }
      return
    }
    await runProject(await reveal(current, files, passwords, revealed), wrapped, directory, work)
  } finally { await rm(work, { recursive: true, force: true }) }
}

async function reveal(input: MaaRunInput, files: PluginFiles, passwords: ReturnType<typeof passwordInputs>, revealed: Set<string>): Promise<MaaRunInput> {
  if (!passwords.size) return input
  return {
    ...input,
    options: await revealOptions(files, input.options, passwords, revealed),
    taskQueue: input.taskQueue && await Promise.all(input.taskQueue.map(async item => item.options
      ? { ...item, options: await revealOptions(files, item.options, passwords, revealed) } : item)),
  }
}

async function runProject(input: MaaRunInput, options: RunOptions, directory: string, work: string) {
  const native = await nativeRuntimePaths(input.nativePython, input.nativeLibraries)
  if (!native) return runMaa(input, options, directory, work)
  const project = await loadProject(input.projectPath)
  const plan = planRun(project, input)
  for (const warning of plan.warnings) runLogger(options).warn(warning)
  const nodeAgent = input.agentNodeRoot && await readNodeAgentEnvironment(input.agentNodeRoot, project.directory) || undefined
  const { adbPath, address, windowHandle, agentPython, adbScreencap, adbInput, win32Screencap, win32Mouse, win32Keyboard } = input
  await invoke(native, { ...plan, directory: project.directory, input: { adbPath, address, windowHandle, agentPython, adbScreencap, adbInput, win32Screencap, win32Mouse, win32Keyboard },
    agents: plan.agents.map(item => bindNodeAgent(item, project.directory, nodeAgent)),
    pretasks: plan.pretasks.map(item => bindNodeAgent(item, project.directory, nodeAgent)),
  }, options, directory, work, input.adbServerPort)
}
