import { access, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The user interface a MaaFramework project package ships with. A project may publish one package per front end; the
 * resources and agents inside are the same, but the programs and native libraries around them differ.
 */
export type Frontend = 'MFAA' | 'MXU' | 'PiCLI' | 'MFW'

const nameMarks: [Frontend, RegExp][] = [
  ['MFAA', /(?<![a-z])mfa(?:a|avalonia)?(?![a-z])/iu], ['MXU', /(?<![a-z])mxu(?![a-z])/iu],
  ['PiCLI', /(?<![a-z])(?:maa)?picli(?![a-z])/iu], ['MFW', /(?<![a-z])mfw(?![a-z])/iu],
]
const markOf = (name: string) => nameMarks.find(([, pattern]) => pattern.test(name))?.[0]

/** Reads the front end from the files of an installation or an extracted package; undefined when they do not tell. */
export async function frontendOf(directory: string, rid?: string): Promise<Frontend | undefined> {
  if (rid && /-mxu$/iu.test(rid)) return 'MXU'
  const has = (name: string) => access(join(directory, name)).then(() => true, () => false)
  const mfaa = await has('MFAAvalonia.dll')
  const maafw = await has('maafw')
  // Files of two front ends in one directory do not tell which one is in use.
  if (mfaa) return maafw ? undefined : 'MFAA'
  if (await has('MFW.exe') || await has('CFA_setting.json')) return 'MFW'
  if (maafw) return 'MXU'
  const entries = await readdir(directory).catch(() => [])
  return entries.some(name => /^(?:lib)?MaaFramework\.(?:dll|so|dylib)$/iu.test(name)) ? 'PiCLI' : undefined
}

/** The package for `frontend` among the release assets that fit this host; undefined when none fits. */
export function pickAsset(names: readonly string[], fits: (name: string) => boolean, frontend: Frontend | undefined) {
  // Incremental packages cannot replace a whole installation.
  const candidates = names.filter(name => fits(name) && !/(?<![a-z])(?:incremental|update)(?![a-z])/iu.test(name))
  const marked = candidates.filter(name => markOf(name))
  if (!marked.length) return candidates[0]
  if (!frontend) {
    if (candidates.length === 1) return candidates[0]
    throw new Error('该项目同时发布多种前端的安装包，但无法从安装目录识别当前是哪一种，请手动更新')
  }
  const found = marked.find(name => markOf(name) === frontend) ?? candidates.find(name => !markOf(name))
  if (!found) throw new Error(`GitHub 发行版没有适用于当前系统的 ${frontend} 版安装包`)
  return found
}
