import type { AdapterTaskEvent, RunResult } from '@auto-mas/plugin-sdk/server/run-lifecycle'

/**
 * The worker and the host talk about task progress through one log line format, so the timeline and the
 * result summary work on every path (forked worker, Python runner, desktop session) without new IPC.
 */
export const taskMarker = '[MaaTask] '

export type TaskMark = {
  /** start, done, fail, skip or timeout. */
  s: 'start' | 'done' | 'fail' | 'skip' | 'timeout'
  /** Task name, unique inside the queue. */
  id: string
  /** Display name. */
  l?: string
  /** Position and total, one based. */
  i?: number
  n?: number
  /** Reason. */
  m?: string
  /** Why a task was skipped: period (already done this day, week or month) or invalid (no longer runnable). */
  k?: 'period' | 'invalid'
}

export function formatTaskMark(mark: TaskMark): string {
  return taskMarker + JSON.stringify(mark)
}

export function parseTaskMark(line: string): TaskMark | undefined {
  if (!line.startsWith(taskMarker)) return undefined
  try {
    const mark = JSON.parse(line.slice(taskMarker.length)) as Partial<TaskMark>
    if (!mark || typeof mark.id !== 'string' || !mark.id || !['start', 'done', 'fail', 'skip', 'timeout'].includes(String(mark.s))) return undefined
    return mark as TaskMark
  } catch { return undefined }
}

/** `AdapterSpec.parseTaskLog`: pure, one event per marker line. */
export function parseMaaTaskLog(line: string): AdapterTaskEvent | undefined {
  const mark = parseTaskMark(line)
  if (!mark) return undefined
  const status = { start: 'started', done: 'completed', fail: 'failed', skip: 'skipped', timeout: 'failed' } as const
  const message = mark.s === 'timeout' ? `超时${mark.m ? `：${mark.m}` : ''}` : mark.m
  return {
    id: `task:${mark.id}`.slice(0, 200), label: (mark.l || mark.id).slice(0, 200), status: status[mark.s],
    ...(message ? { message: message.slice(0, 500) } : {}),
    ...(Number.isInteger(mark.i) && mark.i! > 0 ? { progress: { current: mark.i!, ...(Number.isInteger(mark.n) && mark.n! >= mark.i! ? { total: mark.n } : {}) } } : {}),
  }
}

export type FailureKind = { kind: string; label: string }

/** Turns an error message into a short, human classification. Matches the English worker messages and the Chinese host ones. */
export function classifyFailure(message: string): FailureKind {
  const rules: [RegExp, FailureKind][] = [
    [/timed out|超时/i, { kind: 'timeout', label: '任务超时' }],
    [/could not load resource|无法加载资源/i, { kind: 'resource', label: '资源加载失败' }],
    [/Pretask|前置任务/, { kind: 'pretask', label: '前置任务失败' }],
    [/Agent/, { kind: 'agent', label: 'Agent 异常' }],
    [/could not connect controller|No matching ADB|ADB device|Win32 window|window handle|窗口|设备/i, { kind: 'controller', label: '控制器连接失败' }],
    [/Node SDK|could not load on|原生|native runtime|SDK build/i, { kind: 'environment', label: '运行环境不可用' }],
    [/ProjectInterface|Unknown|cannot run with|No tasks|无法在当前/i, { kind: 'plan', label: '运行计划无效' }],
  ]
  return rules.find(([pattern]) => pattern.test(message))?.[1] ?? { kind: 'task', label: '任务失败' }
}

type Row = { label: string; value: string }

/** Accumulates the run summary from task markers. A fresh one is made per run. */
export class MaaRunReport {
  private readonly rows: Row[] = []
  private readonly open = new Map<string, string>()
  private done = 0
  private failed = 0
  private skippedInvalid = 0
  private skippedPeriod = 0
  private timeouts = 0
  private readonly failures: string[] = []

  line(text: string) {
    const mark = parseTaskMark(text)
    if (!mark) return
    const label = mark.l || mark.id
    if (mark.s === 'start') { this.open.set(mark.id, label); return }
    this.open.delete(mark.id)
    if (mark.s === 'done') { this.done++; this.add(label, '完成') }
    else if (mark.s === 'skip') {
      if (mark.k === 'invalid') this.skippedInvalid++; else this.skippedPeriod++
      this.add(label, `跳过${mark.m ? `：${mark.m}` : ''}`)
    } else {
      this.failed++
      if (mark.s === 'timeout') this.timeouts++
      this.failures.push(label)
      this.add(label, `${mark.s === 'timeout' ? '超时' : '失败'}${mark.m ? `：${mark.m}` : ''}`)
    }
  }

  private add(label: string, value: string) {
    if (this.rows.length < 200) this.rows.push({ label: label.slice(0, 100), value: value.slice(0, 500) })
  }

  result(outcome: 'success' | 'error', failure?: string): RunResult {
    const sections = this.rows.length ? [{ title: '任务结果', rows: this.rows }] : undefined
    const counts = [`完成 ${this.done}`, ...this.failed ? [`失败 ${this.failed}`] : [],
      ...this.skippedPeriod ? [`周期内已完成 ${this.skippedPeriod}`] : [], ...this.skippedInvalid ? [`失效跳过 ${this.skippedInvalid}`] : []].join('，')
    const fields = { completed: this.done, failed: this.failed, skipped: this.skippedPeriod + this.skippedInvalid, timeouts: this.timeouts }
    if (outcome === 'error') {
      const reason = classifyFailure(failure ?? '')
      const stuck = [...this.open.values()][0]
      const detail = this.failures.length ? `未完成任务：${this.failures.slice(0, 5).join('、')}` : stuck ? `中断于：${stuck}` : ''
      return { outcome: 'failed', summary: `${reason.label}。${counts}${detail ? `。${detail}` : ''}`.slice(0, 1000), fields: { ...fields, failure: reason.kind }, sections }
    }
    return { outcome: this.skippedInvalid ? 'incomplete' : 'completed', summary: `${counts}。`.slice(0, 1000), fields, sections }
  }
}
