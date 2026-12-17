import type { Field } from '@auto-mas/plugin-sdk/server/ui'
import type { MaaOptionValue, MaaRunInput } from './project.ts'

export type MaaTaskQueueItem = {
  name: string
  enabled?: boolean
  /** Display name for this copy of the task, at most 40 characters. Does not affect which task runs. */
  label?: string
  options?: Record<string, MaaOptionValue>
}

export function maaTaskQueueField(id: string, account = false): Field {
  return {
    key: 'taskQueue', label: account ? '账号任务实例队列（可选）' : '任务实例队列（可选）',
    kind: 'textarea', editor: `${id}-task-queue`, sourceInputs: [account ? 'scriptId' : 'projectPath', 'controller', 'resource', 'preset'], plannable: true,
    hint: '可重复添加任务并分别设置选项。按天换用不同的队列请使用计划表。留空沿用普通任务队列或项目预设。',
  }
}

export function readMaaTaskQueue(value: unknown): MaaTaskQueueItem[] | undefined {
  if (value == null || typeof value === 'string' && !value.trim()) return undefined
  let entries: unknown = value
  if (typeof value === 'string') {
    try { entries = JSON.parse(value) } catch { throw new Error('任务实例队列格式无效') }
  }
  if (!Array.isArray(entries) || entries.length > 250) throw new Error('任务实例队列必须是至多 250 项的列表')
  const queue = entries.map((item: unknown): MaaTaskQueueItem => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('任务实例格式无效')
    const { name, enabled, options, label } = item as Record<string, unknown>
    if (label !== undefined && (typeof label !== 'string' || label.length > 40)) throw new Error('任务实例名称不能超过 40 个字符')
    if (typeof name !== 'string' || !name.trim()) throw new Error('任务实例缺少名称')
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('任务启用状态必须是布尔值')
    if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
      throw new Error('任务选项必须是按名称填写的对象')
    }
    return { name, ...(typeof label === 'string' && label.trim() && { label: label.trim() }), ...(enabled !== undefined && { enabled }),
      ...(options !== undefined && { options: options as MaaTaskQueueItem['options'] }) }
  })
  return queue.length ? queue : undefined
}

/**
 * Instances of stored queues that still carry the removed per instance `weekdays` (docs/contracts/plans.md §3.2).
 * readMaaTaskQueue ignores them; runs log this so the user moves the restriction into a plan.
 */
export function staleWeekdayInstances(...values: unknown[]): string[] {
  const names: string[] = []
  for (const value of values) {
    let entries: unknown = value
    if (typeof value === 'string') {
      try { entries = JSON.parse(value) } catch { continue }
    }
    if (!Array.isArray(entries)) continue
    for (const item of entries) {
      if (!item || typeof item !== 'object' || !Object.hasOwn(item, 'weekdays')) continue
      const { name, label } = item as Record<string, unknown>
      names.push(typeof label === 'string' && label.trim() ? label.trim() : String(name))
    }
  }
  return names
}

/** The run log line for staleWeekdayInstances, or undefined when there are none. */
export function staleWeekdayWarning(...values: unknown[]): string | undefined {
  const names = staleWeekdayInstances(...values)
  if (!names.length) return undefined
  return `任务实例「${[...new Set(names)].join('、')}」仍保存着旧的按星期设置，现已不再生效，这些实例每天都会运行。请在任务实例队列中重新保存，并改用计划表按天切换。`
}

/** Drops disabled instances. Which queue applies on a given day is decided by plans before the run. */
export function activeMaaTaskQueue(input: MaaRunInput): MaaRunInput {
  if (!input.taskQueue) return input
  const taskQueue = input.taskQueue.filter(item => item.enabled !== false)
  if (!taskQueue.length) throw new Error('任务实例队列中没有启用的任务，请核对任务的启用状态')
  return { ...input, taskQueue, requiredOptions: taskQueue.length === input.taskQueue.length ? input.requiredOptions : undefined }
}
