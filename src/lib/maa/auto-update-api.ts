/**
 * Public call shape of the `maafw.projects` service. Runner plugins (maafw, m9a, mss) cannot import this
 * repository, so they copy these types and reach the service through the Cordis context:
 *
 *   ctx.inject(['maafw.projects'], scope => { const service = scope.get('maafw.projects') as MaaProjectsService })
 *
 * The service is optional: when the project manager plugin is not installed `inject` simply never fires.
 */
export type MaaUpdateSource = 'github' | 'mirrorchyan'
export type MaaUpdateChannel = 'stable' | 'beta'
export type MaaPackageMode = 'full' | 'incremental'

export type MaaUpdateProgress = {
  stage: 'check' | 'download' | 'delta' | 'extract' | 'install' | 'done'
  message: string
  current?: number
  total?: number
}

export type MaaUpdateOptions = {
  source: MaaUpdateSource
  channel?: MaaUpdateChannel
  /** Incremental falls back to the full package whenever the delta cannot be applied. */
  packageMode?: MaaPackageMode
  /** Mirror Chyan CDK. Never logged or returned. */
  cdk?: string
  /** `http(s)://host:port` proxy for every request of this update. */
  proxy?: string
  onProgress?: (progress: MaaUpdateProgress) => void
  signal?: AbortSignal
}

export type MaaUpdateResult = {
  updated: boolean
  from?: string
  to?: string
  source: MaaUpdateSource
  packageType?: 'full' | 'incremental'
  /** Why nothing was installed, for example `已是最新版本`. */
  reason?: string
  /** Mirror Chyan could still tell the version but the CDK was refused, for example `CDK 已过期`. */
  cdkProblem?: string
}

export type MaaProjectsService = {
  /** `projectPath` is the managed project directory (the one holding `.automasc-maafw.json`) or its id. */
  update(projectPath: string, options: MaaUpdateOptions): Promise<MaaUpdateResult>
  /** Same lookup as `update`, installs nothing. */
  check(projectPath: string, options: MaaUpdateOptions): Promise<MaaUpdateResult & { latest?: string; available: boolean }>
}
