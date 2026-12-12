import { createHash } from 'node:crypto'
import { open, mkdir } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'

export type Loader = typeof fetch

/** Rejects credentials in the URL, plain HTTP, explicit ports and IP literals. */
export function secureUrl(raw: string, hosts?: ReadonlySet<string>): URL {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('更新源返回了无效地址') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || isIP(url.hostname.replace(/^\[|\]$/gu, '')) ||
    url.hostname === 'localhost' || (hosts && !hosts.has(url.hostname))) throw new Error('更新源地址不在认可范围内')
  return url
}

export function redact(message: string, ...secrets: (string | undefined)[]) {
  let result = message
  for (const secret of secrets) if (secret) result = result.split(secret).join('***')
  return result
}

/** Builds a fetch that uses the proxy. Needs the `undici` package, which the host may not ship. */
export async function proxyFetch(proxy: string | undefined): Promise<Loader> {
  if (!proxy?.trim()) return fetch
  let url: URL
  try { url = new URL(proxy.trim()) } catch { throw new Error('代理地址无效，请填写 http://主机:端口') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error('代理地址仅支持 http 或 https')
  let undici: { ProxyAgent: new (uri: string) => object } | undefined
  const name = 'undici'
  try { undici = await import(/* @vite-ignore */ name) } catch { undici = undefined }
  if (!undici?.ProxyAgent) throw new Error('当前运行环境未提供 undici，无法为项目更新使用代理。请改用系统环境变量 HTTP_PROXY 与 NODE_USE_ENV_PROXY=1 启动')
  const dispatcher = new undici.ProxyAgent(url.href)
  return ((input, init) => fetch(input, { ...init, dispatcher } as RequestInit)) as Loader
}

const redirects = new Set([301, 302, 303, 307, 308])

/** GET with manual redirects; every hop must pass `secureUrl`. Returns the response and the final URL. */
export async function secureGet(address: string, load: Loader, signal: AbortSignal, init: RequestInit = {}, hosts?: ReadonlySet<string>) {
  let url = secureUrl(address, hosts)
  for (let hop = 0; hop <= 5; hop++) {
    const response = await load(url, { ...init, redirect: 'manual', signal })
    const location = response.headers.get('location')
    if (!redirects.has(response.status) || !location) return { response, url }
    await response.body?.cancel()
    url = secureUrl(new URL(location, url).href, hosts)
  }
  throw new Error('更新源重定向次数过多')
}

export async function boundedJson(response: Response, limit = 1024 * 1024) {
  if (!response.body) throw new Error(`更新源响应为空（HTTP ${response.status}）`)
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) throw new Error('更新源响应过大')
      parts.push(chunk.value)
    }
  } finally { await reader.cancel() }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { throw new Error('更新源未返回有效 JSON') }
}

/** Streams a download into `directory`, enforcing a size cap and the expected SHA-256. */
export async function downloadVerified(url: string, directory: string, name: string, options: {
  sha256: string; size?: number; maxBytes: number; load: Loader; signal: AbortSignal; hosts?: ReadonlySet<string>
  onBytes?: (received: number, total?: number) => void
}) {
  if (!/^[\w][\w .-]{0,100}$/u.test(name)) throw new Error('更新包文件名无效')
  await mkdir(directory, { recursive: true })
  const { response } = await secureGet(url, options.load, options.signal, {}, options.hosts)
  if (!response.ok || !response.body) throw new Error(`更新包下载失败（HTTP ${response.status}）`)
  const declared = Number(response.headers.get('content-length'))
  const limit = options.size ?? options.maxBytes
  if (Number.isFinite(declared) && declared > limit) throw new Error('更新包大小超出限制')
  const target = join(directory, name)
  const file = await open(target, 'wx')
  const hash = createHash('sha256')
  const reader = response.body.getReader()
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) throw new Error('更新包大小超出限制或与清单不一致')
      hash.update(chunk.value)
      await file.writeFile(chunk.value)
      options.onBytes?.(size, options.size ?? (Number.isFinite(declared) && declared > 0 ? declared : undefined))
    }
  } finally { await reader.cancel(); await file.close() }
  if (options.size !== undefined && size !== options.size) throw new Error('更新包大小与清单不一致')
  if (hash.digest('hex') !== options.sha256.toLowerCase()) throw new Error('更新包 SHA-256 校验失败')
  return target
}
