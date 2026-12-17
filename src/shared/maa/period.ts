import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GameDay } from '@auto-mas/plugin-sdk/server/game-clock'

/**
 * "Run once per day, week or month" tasks, counted by the run's game day (docs/contracts/plans.md §2.8).
 * Records live in the account's private plugin directory: { daily: { task: '2026-01-31' }, weekly: {...}, monthly: {...} }.
 */
export type PeriodTasks = { daily: string[]; weekly: string[]; monthly: string[] }
type Period = keyof PeriodTasks
export type PeriodRecords = Record<Period, Record<string, string>>

const periods: Period[] = ['daily', 'weekly', 'monthly']
const file = 'period-tasks.json'

export function periodKeys(day: Pick<GameDay, 'date' | 'week' | 'month'>): Record<Period, string> {
  return { daily: day.date, weekly: day.week, monthly: day.month }
}

export function readPeriodTasks(value: unknown): PeriodTasks {
  const list = (entry: unknown) => {
    const items = typeof entry === 'string' && entry.trim().startsWith('[') ? JSON.parse(entry) : entry
    return Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string' && !!item) : []
  }
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return { daily: list(source.daily), weekly: list(source.weekly), monthly: list(source.monthly) }
}

export async function loadPeriodRecords(directory: string): Promise<PeriodRecords> {
  const records: PeriodRecords = { daily: {}, weekly: {}, monthly: {} }
  let parsed: unknown
  try { parsed = JSON.parse(await readFile(join(directory, file), 'utf8')) } catch { return records }
  if (!parsed || typeof parsed !== 'object') return records
  for (const period of periods) {
    const entries = (parsed as Record<string, unknown>)[period]
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    for (const [task, key] of Object.entries(entries)) if (typeof key === 'string') records[period][task] = key
  }
  return records
}

export async function savePeriodRecords(directory: string, records: PeriodRecords) {
  const temporary = join(directory, `${file}.tmp`)
  await writeFile(temporary, JSON.stringify(records), { mode: 0o600 })
  await rename(temporary, join(directory, file))
}

export type PeriodPlanTask = { name: string }

/** Splits planned tasks into those to run and those already done this period. A task listed twice runs once per round. */
export function splitPeriodTasks<T extends PeriodPlanTask>(tasks: readonly T[], limits: PeriodTasks, records: PeriodRecords, day: GameDay) {
  const keys = periodKeys(day)
  const seen = new Set<string>()
  const run: T[] = []
  const skipped: { task: T; reason: string }[] = []
  for (const task of tasks) {
    const done = (period: Period) => limits[period].includes(task.name) && records[period][task.name] === keys[period]
    const reason = done('daily') ? '今日已正常完成' : done('monthly') ? '本月已正常完成' : done('weekly') ? '本周已正常完成' : undefined
    if (reason) { skipped.push({ task, reason }); continue }
    if (periods.some(period => limits[period].includes(task.name))) {
      if (seen.has(task.name)) { skipped.push({ task, reason: '本轮已安排一次' }); continue }
      seen.add(task.name)
    }
    run.push(task)
  }
  return { run, skipped }
}

/** Records tasks as done now, only for the periods that restrict them. */
export function markPeriodDone(records: PeriodRecords, limits: PeriodTasks, task: string, day: GameDay): boolean {
  const keys = periodKeys(day)
  let changed = false
  for (const period of periods) {
    if (limits[period].includes(task) && records[period][task] !== keys[period]) { records[period][task] = keys[period]; changed = true }
  }
  return changed
}
