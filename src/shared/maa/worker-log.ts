import { runLogger, type LogLevel } from '@auto-mas/plugin-sdk/server/logging'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'

/**
 * 运行 MaaFramework 的子进程只能往标准输出写文字。它自己的提示以等级标记开头，父进程据此按等级写日志；
 * 其余行是 MaaFramework 和 Agent 的原始输出，只进运行历史。
 */
const levels: Record<string, LogLevel> = { DBG: 'debug', INF: 'info', WRN: 'warn', ERR: 'error' }

export function workerLog(options: Pick<RunOptions, 'log' | 'logger'>): (line: string) => void {
  const logger = runLogger(options)
  return line => {
    const match = /^\[(DBG|INF|WRN|ERR)\] (.+)$/u.exec(line)
    if (match) logger[levels[match[1]]](match[2])
    else options.log(line)
  }
}
