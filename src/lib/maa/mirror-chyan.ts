import { boundedJson, redact, secureGet, type Loader } from './network.ts'

const errors: Record<number, string> = {
  1001: '获取版本信息的 URL 参数不正确', 7001: 'CDK 已过期', 7002: 'CDK 错误', 7003: 'CDK 今日下载次数已达上限',
  7004: 'CDK 类型和待下载的资源不匹配', 7005: 'CDK 已被封禁', 8001: '对应架构和系统下的资源不存在',
  8002: '错误的系统参数', 8003: '错误的架构参数', 8004: '错误的更新通道参数', 1: '未知错误类型',
}
const cdkCodes = new Set([7001, 7002, 7003, 7004, 7005])

export type MirrorRelease = {
  version: string
  /** Present only when a valid CDK was supplied. */
  url?: string
  sha256?: string
  size?: number
  packageType: 'full' | 'incremental'
  cdkProblem?: string
}

export function mirrorTarget() {
  const os = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'macos' : 'linux'
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'arm64' : undefined
  if (!arch) throw new Error(`Mirror酱不支持 ${process.arch} 架构`)
  return { os, arch }
}

/**
 * Asks Mirror Chyan for the latest version. `currentVersion` makes it answer with an incremental package when one
 * exists. Without a CDK only the version is returned.
 */
export async function mirrorLatest(rid: string, options: { channel: string; cdk?: string; currentVersion?: string; load: Loader; signal: AbortSignal }): Promise<MirrorRelease> {
  if (!/^[\w.-]{1,64}$/u.test(rid)) throw new Error('interface.json 的 mirrorchyan_rid 无效')
  const query = new URLSearchParams({ user_agent: 'AutoMasGui', channel: options.channel, ...mirrorTarget() })
  if (options.currentVersion) query.set('current_version', options.currentVersion)
  if (options.cdk) query.set('cdk', options.cdk)
  let body: { code?: unknown; msg?: unknown; data?: Record<string, unknown> }
  try {
    const { response } = await secureGet(`https://mirrorchyan.com/api/resources/${rid}/latest?${query}`, options.load, options.signal,
      { headers: { Accept: 'application/json' } }, new Set(['mirrorchyan.com']))
    body = await boundedJson(response)
    if (!body || typeof body !== 'object') throw new Error('Mirror酱响应结构无效')
    if (!response.ok && typeof body.code !== 'number') throw new Error(`Mirror酱查询失败（HTTP ${response.status}）`)
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : String(error), options.cdk))
  }
  const code = typeof body.code === 'number' ? body.code : 0
  const data = body.data && typeof body.data === 'object' ? body.data : {}
  const version = typeof data.version_name === 'string' ? data.version_name.trim() : ''
  if (code !== 0 && !(cdkCodes.has(code) && version)) throw new Error(`Mirror酱 [${code}]：${errors[code] ?? errors[1]}`)
  if (!version) throw new Error('Mirror酱未返回版本号')
  const url = typeof data.url === 'string' && data.url ? data.url : undefined
  const sha256 = typeof data.sha256 === 'string' && /^[a-f\d]{64}$/iu.test(data.sha256) ? data.sha256 : undefined
  const size = typeof data.filesize === 'number' && Number.isSafeInteger(data.filesize) && data.filesize > 0 ? data.filesize : undefined
  return { version, url: code === 0 ? url : undefined, sha256, size,
    packageType: data.update_type === 'incremental' ? 'incremental' : 'full',
    cdkProblem: cdkCodes.has(code) ? errors[code] : undefined }
}
