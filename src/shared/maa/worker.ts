import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { loadProject, planRun, projectPath } from './project.ts';
import type { MaaRunInput } from './project.ts';
import { bindNodeAgent, readNodeAgentEnvironment } from './node-agent-path.ts';
import { isPythonCommand, readLines, terminateTree } from './process.ts';
import { formatTaskMark } from './run-report.ts';

type WorkerRequest = { type: 'run'; input: MaaRunInput } | { type: 'stop' };
type ProjectCommand = { executable: string; args: string[] };
type CommandOutcome = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
type ControllerPlan = ReturnType<typeof planRun>['controller'];

const cancellation = new AbortController();
const signal = cancellation.signal;
let activeTasker: maa.Tasker | undefined;
let nativeStop: Promise<unknown> | undefined;
let running = false;

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function deliver(message: object) {
  if (process.connected) process.send?.(message, () => undefined);
}

function stop() {
  if (!nativeStop && activeTasker) {
    const tasker = activeTasker;
    try {
      nativeStop = tasker.post_stop().wait().catch((error: unknown) => log(`MaaFramework stop request failed: ${String(error)}`));
    } catch (error) {
      log(`MaaFramework stop request failed: ${String(error)}`);
    }
  }
  cancellation.abort(new DOMException('MaaFramework run stopped.', 'AbortError'));
}

function resolveCommand(directory: string, command: string): string {
  const expanded = command.replaceAll('{PROJECT_DIR}', directory);
  if (isAbsolute(expanded)) return expanded;
  const local = resolve(directory, expanded);
  if (/[\\/]/.test(expanded) || existsSync(local)) return local;
  if (process.platform === 'win32' && existsSync(`${local}.exe`)) return `${local}.exe`;
  return expanded;
}

function startProjectCommand(
  command: ProjectCommand,
  args: string[],
  directory: string,
  environment: NodeJS.ProcessEnv,
  label: string,
  terminateOnAbort: boolean,
  agentPython?: string,
) {
  signal.throwIfAborted();
  const executable = agentPython && isPythonCommand(command.executable) ? agentPython : resolveCommand(directory, command.executable);
  const env = { ...process.env, ...environment };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, args, {
    cwd: directory,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const pid = child.pid;
  if (pid) deliver({ type: 'process-started', pid });

  async function terminate() {
    if (pid && child.exitCode === null && child.signalCode === null) await terminateTree(pid);
  }

  function onAbort() { void terminate(); }
  if (terminateOnAbort) signal.addEventListener('abort', onAbort, { once: true });
  let launchError: Error | undefined;
  child.once('error', (error) => { launchError = error; });
  const started = new Promise<boolean>((done) => {
    child.once('spawn', () => done(true));
    child.once('error', () => done(false));
  });
  const outcome = new Promise<CommandOutcome>((done) => child.once('close', (code, exitSignal) => {
    signal.removeEventListener('abort', onAbort);
    if (pid) deliver({ type: 'process-exited', pid });
    done({ code, signal: exitSignal, error: launchError });
  }));
  readLines(child.stdout, (line) => log(`[${label}] ${line}`));
  readLines(child.stderr, (line) => log(`[${label} stderr] ${line}`));
  return { outcome, started, terminate };
}

function commandFailure(label: string, outcome: CommandOutcome): Error {
  return new Error(outcome.error ? `${label} could not start: ${outcome.error.message}`
    : `${label} exited with ${outcome.signal ?? outcome.code ?? 'unknown status'}.`);
}

function expandArgs(args: string[], directory: string): string[] {
  return args.map((arg) => arg.replaceAll('{PROJECT_DIR}', directory));
}

async function loadSDK(): Promise<typeof maa> {
  try {
    await import('@maaxyz/maa-node');
  } catch (error) {
    throw new Error(`MaaFramework Node SDK could not load on ${process.platform}-${process.arch}: ${String(error)}`);
  }
  if (!globalThis.maa?.Global || !globalThis.maa.Tasker || !globalThis.maa.Resource) {
    throw new Error(`MaaFramework Node SDK is unavailable on ${process.platform}-${process.arch}.`);
  }
  return globalThis.maa;
}

function winMethod(table: Record<string, string>, value: unknown, fallback: string, combine = false): string {
  const names = typeof value === 'string' ? (combine ? value.split(/[|,]/) : [value]) : [fallback];
  let result = 0n;
  for (const name of names) {
    const key = name.trim();
    if (!Object.hasOwn(table, key)) throw new Error(`Unknown Win32 controller method "${key}".`);
    result |= BigInt(table[key]);
  }
  return result.toString();
}

/** The original passes signed masks (for example -57). The framework wants the unsigned 64 bit value. */
function mask(value: number | undefined, fallback: string): string {
  if (value === undefined || !Number.isSafeInteger(value)) return fallback;
  return BigInt.asUintN(64, BigInt(value)).toString();
}

function setDisplay(controller: maa.Controller, config: ControllerPlan): void {
  if (config.display_raw === true) controller.screenshot_use_raw_size = true;
  else if (Array.isArray(config.display_expand) && config.display_expand.length === 2 && config.display_expand.every((part) => Number.isInteger(part) && part > 0)) {
    controller.screenshot_target_expand = [config.display_expand[0], config.display_expand[1]];
  } else if (typeof config.display_long_side === 'number') controller.screenshot_target_long_side = config.display_long_side;
  else controller.screenshot_target_short_side = typeof config.display_short_side === 'number' ? config.display_short_side : 720;
}

function configOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function makeController(sdk: typeof maa, definition: ControllerPlan, input: MaaRunInput, directory: string): Promise<maa.Controller> {
  if (definition.type === 'Adb') {
    if (!sdk.AdbController || !sdk.AdbScreencapMethod || !sdk.AdbInputMethod) throw new Error('This MaaFramework SDK build lacks ADB support.');
    const adb = input.adbPath && resolveCommand(directory, input.adbPath);
    const devices = await sdk.AdbController.find(adb) ?? [];
    const matches = input.address ? devices.filter((item) => item[2] === input.address) : devices;
    if (matches.length > 1) throw new Error('Multiple ADB devices match. Set an explicit device address.');
    const device = matches[0];
    if (device) {
      const [, adbPath, address, screencap, inputMethod, config] = device;
      log(`ADB device ${address}`);
      return new sdk.AdbController(adbPath, address, mask(input.adbScreencap, screencap) as typeof screencap, mask(input.adbInput, inputMethod) as typeof inputMethod, config);
    }
    if (!input.address || !adb) throw new Error('No matching ADB device was discovered. Connect a device or set both its ADB executable and address.');
    log(`ADB device ${input.address}`);
    return new sdk.AdbController(adb, input.address, mask(input.adbScreencap, sdk.AdbScreencapMethod.Default) as typeof sdk.AdbScreencapMethod.Default,
      mask(input.adbInput, sdk.AdbInputMethod.Default) as typeof sdk.AdbInputMethod.Default, '{}');
  }

  if (!sdk.Win32Controller || !sdk.Win32ScreencapMethod || !sdk.Win32InputMethod) throw new Error('This MaaFramework SDK build lacks Win32 support.');
  const config = configOf(definition.win32);
  let handle: maa.DesktopHandle;
  if (input.windowHandle !== undefined) {
    if (!Number.isSafeInteger(input.windowHandle) || input.windowHandle <= 0) throw new Error('The Win32 window handle must be a positive safe integer.');
    handle = String(input.windowHandle) as maa.DesktopHandle;
  } else {
    const classRegex = typeof config.class_regex === 'string' && config.class_regex ? new RegExp(config.class_regex) : undefined;
    const titleRegex = typeof config.window_regex === 'string' && config.window_regex ? new RegExp(config.window_regex) : undefined;
    if (!classRegex && !titleRegex) throw new Error('Set a Win32 window handle or define a window title or class filter in ProjectInterface.');
    const windows = await sdk.Win32Controller.find() ?? [];
    const matches = windows.filter(([, className, title]) => (!classRegex || classRegex.test(className)) && (!titleRegex || titleRegex.test(title)));
    if (matches.length === 0) throw new Error('No Win32 window matches the ProjectInterface controller.');
    if (matches.length > 1) throw new Error('Multiple Win32 windows match. Set an explicit window handle.');
    handle = matches[0][0];
  }
  log(`Win32 window ${handle}`);
  return new sdk.Win32Controller(
    handle,
    winMethod(sdk.Win32ScreencapMethod, input.win32Screencap || config.screencap, 'Background', true),
    winMethod(sdk.Win32InputMethod, input.win32Mouse || config.mouse, 'PostMessage'),
    winMethod(sdk.Win32InputMethod, input.win32Keyboard || config.keyboard, 'PostMessage'),
  );
}

async function requireSuccess(job: { wait: () => Promise<{ succeeded: boolean }> }, failure: string) {
  const completed = await job.wait();
  signal.throwIfAborted();
  if (!completed.succeeded) throw new Error(failure);
}

function cleanup(action: () => void) {
  try { action(); } catch (error) { log(`MaaFramework cleanup warning: ${String(error)}`); }
}

async function execute(input: MaaRunInput): Promise<void> {
  const project = await loadProject(input.projectPath);
  const plan = planRun(project, input);
  const nodeAgent = input.agentNodeRoot && await readNodeAgentEnvironment(input.agentNodeRoot, project.directory) || undefined;
  signal.throwIfAborted();
  const sdk = await loadSDK();
  sdk.Global.stdout_level = 'Warn';
  const environment = { ...plan.agentEnvironment, PI_CLIENT_MAAFW_VERSION: sdk.Global.version };
  log(`MaaFramework ${sdk.Global.version} · ${project.label} · ${plan.controller.name} · ${plan.resource.name}`);
  for (const warning of plan.warnings) log(warning);
  if (plan.controller.permission_required === true) log('This controller requires the application to run with administrator privileges.');

  for (const [index, pretask] of plan.pretasks.entries()) {
    const label = `Pretask ${index + 1}`;
    log(`${label} starting`);
    const command = bindNodeAgent(pretask, project.directory, nodeAgent);
    const args = expandArgs(command.args, command.directory);
    if (pretask.optionArgument) args.push(pretask.optionArgument);
    const { outcome } = startProjectCommand(command, args, command.directory, environment, label, true, input.agentPython);
    const completed = await outcome;
    signal.throwIfAborted();
    if (completed.code !== 0 || completed.error) throw commandFailure(label, completed);
  }

  const resource = new sdk.Resource();
  let controller: maa.Controller | undefined;
  let tasker: maa.Tasker | undefined;
  const clients: maa.Client[] = [];
  const agents: Array<ReturnType<typeof startProjectCommand>> = [];
  const unexpectedExit = Promise.withResolvers<never>();
  // Observe the rejection even if it occurs between two native jobs.
  void unexpectedExit.promise.catch(() => undefined);
  let taskOperation: Promise<void> | undefined;
  let agentError: Error | undefined;
  let cleaning = false;
  try {
    for (const path of plan.resourcePaths) {
      signal.throwIfAborted();
      log(`Loading resource ${path}`);
      await requireSuccess(resource.post_bundle(path), `MaaFramework could not load resource ${path}.`);
    }
    if (typeof plan.resource.hash === 'string' && resource.hash !== plan.resource.hash) log(`Resource hash mismatch for ${plan.resource.name}.`);
    for (const path of plan.attachedPaths) {
      log(`Loading controller resource ${path}`);
      await requireSuccess(resource.post_bundle(path), `MaaFramework could not load resource ${path}.`);
    }
    signal.throwIfAborted();
    controller = await makeController(sdk, plan.controller, input, project.directory);
    signal.throwIfAborted();
    setDisplay(controller, plan.controller);
    await requireSuccess(controller.post_connection(), `MaaFramework could not connect controller ${plan.controller.name}.`);

    tasker = new sdk.Tasker();
    tasker.controller = controller;
    tasker.resource = resource;
    if (!tasker.inited) throw new Error('MaaFramework could not initialize the tasker.');
    activeTasker = tasker;

    if (plan.agents.length && !sdk.Client) throw new Error('This MaaFramework SDK build lacks Agent Client support.');
    for (const [index, agent] of plan.agents.entries()) {
      signal.throwIfAborted();
      const client = new sdk.Client(agent.identifier);
      clients.push(client);
      client.bind_resource(resource);
      client.register_resource_sink(resource);
      client.register_controller_sink(controller);
      client.register_tasker_sink(tasker);
      const label = `Agent ${index + 1}`;
      log(`${label} starting`);
      const command = bindNodeAgent(agent, project.directory, nodeAgent);
      const args = [...expandArgs(command.args, command.directory), client.identifier];
      const spawned = startProjectCommand(command, args, command.directory, environment, label, false, input.agentPython);
      agents.push(spawned);
      void spawned.outcome.then((outcome) => {
        if (!cleaning && !signal.aborted) {
          agentError = commandFailure(label, outcome);
          unexpectedExit.reject(agentError);
        }
      });
      if (!(await spawned.started)) throw commandFailure(label, await spawned.outcome);
      client.timeout = '10000';
      // The SDK holds the client handle for the duration of connect().
      await client.connect();
      signal.throwIfAborted();
      if (agentError) throw agentError;
      if (!client.connected) throw new Error(`${label} did not connect to MaaFramework.`);
      client.timeout = '30000';
    }

    for (const item of plan.skipped) log(formatTaskMark({ s: 'skip', id: item.name, m: item.reason, k: 'invalid' }));
    const failures: string[] = [];
    const total = plan.tasks.length;
    for (const [index, task] of plan.tasks.entries()) {
      signal.throwIfAborted();
      if (agentError) throw agentError;
      const id = `${index + 1}.${task.name}`;
      const mark = { id, l: task.label, i: index + 1, n: total };
      log(formatTaskMark({ s: 'start', ...mark }));
      log(`Starting ${task.name} (${task.entry})`);
      const job = tasker.post_task(task.entry, task.override);
      taskOperation = job.wait().then(() => undefined);
      let timedOut = false;
      const timer = task.limitMinutes > 0 ? setTimeout(() => {
        timedOut = true;
        log(`Task ${task.name} exceeded ${task.limitMinutes} minutes. Stopping it.`);
        try { void tasker?.post_stop().wait().catch(() => undefined); } catch (error) { log(`MaaFramework stop request failed: ${String(error)}`); }
      }, task.limitMinutes * 60_000) : undefined;
      let succeeded = false;
      try {
        succeeded = (await Promise.race([job.wait(), unexpectedExit.promise])).succeeded;
      } finally { clearTimeout(timer); }
      signal.throwIfAborted();
      if (succeeded && !timedOut) {
        log(formatTaskMark({ s: 'done', ...mark }));
        log(`Completed ${task.name}`);
        continue;
      }
      const reason = timedOut ? `${task.limitMinutes} 分钟` : undefined;
      log(formatTaskMark({ s: timedOut ? 'timeout' : 'fail', ...mark, ...(reason && { m: reason }) }));
      if (!task.nonFatal) failures.push(task.name);
      else log(`Task ${task.name} failed. It does not count against the run.`);
      if (task.abortRound || timedOut && index === 0) {
        log(`Task ${task.name} ended the round.`);
        break;
      }
      log(`Task ${task.name} failed. Continuing with the next task.`);
    }
    if (failures.length) throw new Error(`MaaFramework task ${failures.slice(0, 5).join(', ')} failed${failures.length > 5 ? ` and ${failures.length - 5} more` : ''}.`);
  } catch (error) {
    if (activeTasker?.running) stop();
    throw error;
  } finally {
    cleaning = true;
    await nativeStop;
    await taskOperation?.catch(() => undefined);
    activeTasker = undefined;
    for (const client of clients.reverse()) {
      cleanup(() => { if (client.connected) client.disconnect(); });
      cleanup(() => client.destroy());
    }
    await Promise.all(agents.map((agent) => agent.terminate()));
    if (tasker) cleanup(() => tasker?.destroy());
    if (controller) cleanup(() => controller?.destroy());
    cleanup(() => resource.destroy());
  }
}

async function finish(message: object, code: number) {
  // Complete pipe writes and IPC before exiting the isolated native process.
  await new Promise<void>((done) => process.stdout.write('', () => done()));
  if (process.connected) process.send?.(message, () => process.exit(code));
  else process.exit(code);
}

const stdio = !process.connected && process.argv.includes('--mas-stdio');
function handleRequest(request: WorkerRequest) {
  if (request.type === 'stop') stop();
  if (request.type === 'run' && !running) {
    running = true;
    void execute(request.input).then(
      () => finish({ type: 'done' }, 0),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (stdio) log(message);
        return finish({ type: 'failed', error: message }, 1);
      },
    );
  }
}
function disconnected() {
  stop();
  setTimeout(() => process.exit(1), 4_000).unref();
}
if (stdio) {
  const commands = createInterface({ input: process.stdin });
  commands.on('line', line => {
    try {
      if (Buffer.byteLength(line) > 256 * 1024) throw new Error('MaaFramework worker input is too large.');
      const message = JSON.parse(line) as WorkerRequest;
      if (message?.type !== 'run' && message?.type !== 'stop') throw new Error('MaaFramework worker input is invalid.');
      handleRequest(message);
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
      if (running) disconnected();
      else void finish({ type: 'failed' }, 1);
    }
  });
  commands.once('close', disconnected);
} else {
  process.on('message', handleRequest);
  process.once('disconnect', disconnected);
}
