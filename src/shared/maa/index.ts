import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { adbEnvironment } from '@auto-mas/plugin-sdk/server/environment';
import { readLines, terminateTree } from './process.ts';
import { workerLog } from './worker-log.ts';
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle';
import type { MaaRunInput } from './project.ts';

export { inspectProject } from './project.ts';
export type { MaaOptionValue, MaaRunInput } from './project.ts';

type WorkerMessage =
  | { type: 'process-started' | 'process-exited'; pid: number }
  | { type: 'done' }
  | { type: 'failed'; error: string };

const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url));

export async function runMaa(input: MaaRunInput, options: RunOptions, directory: string, work: string): Promise<void> {
  const { signal, started, launchProcess } = options;
  const log = workerLog(options);
  signal.throwIfAborted();
  const env = { TMPDIR: work, TEMP: work, TMP: work, PYTHONDONTWRITEBYTECODE: '1', ...adbEnvironment(input.adbServerPort), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  if (launchProcess) {
    await launchProcess({ command: process.execPath, args: [workerPath, '--mas-stdio'], env, cwd: directory,
      stdin: JSON.stringify({ type: 'run', input }) }, { ...options, log });
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const worker = fork(workerPath, [], {
      cwd: directory,
      detached: process.platform !== 'win32',
      env: { ...process.env, ...env },
      execArgv: [],
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const processes = new Set<number>();
    let result: { error?: Error } | undefined;
    let workerError: Error | undefined;
    let stopTimer: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let settled = false;

    function abort() {
      if (worker.connected) worker.send({ type: 'stop' }, () => undefined);
      stopTimer = setTimeout(() => {
        log('[WRN] MaaFramework 没有在 5 秒内停止，正在结束它和项目启动的进程');
        if (worker.pid) void terminateTree(worker.pid);
        for (const pid of processes) void terminateTree(pid);
        deadline = setTimeout(() => {
          if (worker.connected) worker.disconnect();
          worker.stdout?.destroy();
          worker.stderr?.destroy();
          worker.unref();
          void finish(null, null);
        }, 2_000);
      }, 5_000);
    }

    async function finish(code: number | null, exitSignal: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      clearTimeout(stopTimer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      await Promise.all([...processes].map(terminateTree));
      if (signal.aborted) reject(signal.reason);
      else if (result?.error) reject(result.error);
      else if (workerError) reject(workerError);
      else if (code === 0 && result) resolve();
      else reject(new Error(`MaaFramework worker exited before completing (${exitSignal ?? code ?? 'unknown status'}).`));
    }

    readLines(worker.stdout, log);
    readLines(worker.stderr, (line) => log(`[MaaFramework stderr] ${line}`));
    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'process-started') processes.add(message.pid);
      if (message.type === 'process-exited') processes.delete(message.pid);
      if (message.type === 'failed') result = { error: new Error(message.error) };
      if (message.type === 'done') result = {};
    });
    worker.once('error', (error) => { workerError = error; });
    worker.once('spawn', () => {
      try { started?.('MaaFramework Worker 已启动'); }
      catch (error) { workerError = error instanceof Error ? error : new Error(String(error)); abort(); }
    });
    worker.once('close', (code, exitSignal) => void finish(code, exitSignal));
    worker.send({ type: 'run', input }, (error) => {
      if (error) workerError = error;
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}
