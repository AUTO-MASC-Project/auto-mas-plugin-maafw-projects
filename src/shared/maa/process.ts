import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export function isPythonCommand(command: string) {
  return /^python3?(?:\.exe)?$/iu.test(command);
}

export function isNodeCommand(command: string) {
  return /^node(?:\.exe)?$/iu.test(command);
}

export function readLines(stream: Readable | null, onLine: (line: string) => void): void {
  if (stream) createInterface({ input: stream }).on('line', (line) => { if (line) onLine(line); });
}

export async function terminateTree(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    // The worker and project processes each start a new process group.
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    return;
  }
  await new Promise<void>((done) => {
    execFile('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { timeout: 1_500, windowsHide: true }, (error) => {
      if (error) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      done();
    });
  });
}
