import type { Field } from '@auto-mas/plugin-sdk/server/ui'
import type { MaaOptionValue, MaaRunInput } from './project.ts'

export type MaaTaskQueueItem = {
  name: string
  enabled?: boolean
  weekdays?: number[]
  /** Display name for this copy of the task, at most 40 characters. Does not affect which task runs. */
  label?: string
  options?: Record<string, MaaOptionValue>
}

export function maaTaskQueueField(id: string, account = false): Field {
  return {
    key: 'taskQueue', label: account ? '账号任务实例队列（可选）' : '任务实例队列（可选）',
    kind: 'textarea', editor: `${id}-task-queue`, sourceInputs: [account ? 'scriptId' : 'projectPath', 'controller', 'resource', 'preset'],
    hint: '可重复添加任务，分别设置运行日期和选项。留空沿用任务计划、普通任务队列或项目预设。',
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
    const { name, enabled, weekdays, options, label } = item as Record<string, unknown>
    if (label !== undefined && (typeof label !== 'string' || label.length > 40)) throw new Error('任务实例名称不能超过 40 个字符')
    if (typeof name !== 'string' || !name.trim()) throw new Error('任务实例缺少名称')
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('任务启用状态必须是布尔值')
    if (weekdays !== undefined && (!Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6))) {
      throw new Error('任务运行星期无效')
    }
    if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
      throw new Error('任务选项必须是按名称填写的对象')
    }
    return { name, ...(typeof label === 'string' && label.trim() && { label: label.trim() }), ...(enabled !== undefined && { enabled }), ...(weekdays !== undefined && { weekdays: weekdays as number[] }),
      ...(options !== undefined && { options: options as MaaTaskQueueItem['options'] }) }
  })
  return queue.length ? queue : undefined
}

export function activeMaaTaskQueue(input: MaaRunInput, weekday = new Date().getDay()): MaaRunInput {
  if (!input.taskQueue) return input
  const taskQueue = input.taskQueue.filter(item => item.enabled !== false && (!item.weekdays?.length || item.weekdays.includes(weekday)))
  if (!taskQueue.length) throw new Error('今天没有启用的任务实例，请核对任务队列的启用状态和运行星期')
  return { ...input, taskQueue, requiredOptions: taskQueue.length === input.taskQueue.length ? input.requiredOptions : undefined }
}
