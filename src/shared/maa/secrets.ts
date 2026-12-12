import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import type { PluginFiles } from '@auto-mas/plugin-sdk/server/files'

/**
 * ProjectInterface password inputs are never stored as text. A saved value is replaced by an opaque token
 * and the sealed value lives in the plugin's private data directory. Tokens are revealed only for a run.
 */
export const secretPrefix = 'mas-secret:'
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

export function isSecretToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(secretPrefix) && identifier.test(value.slice(secretPrefix.length))
}

type Options = Record<string, unknown> | undefined
type InputDefinition = { name: string; password?: boolean }
export type PasswordInputs = ReadonlyMap<string, readonly string[]>

/** Option name to the names of its password inputs. */
export function passwordInputs(options: readonly { name: string; inputs: readonly InputDefinition[] }[]): PasswordInputs {
  return new Map(options.map(option => [option.name, option.inputs.filter(input => input.password).map(input => input.name)] as const)
    .filter(([, names]) => names.length))
}

async function vault(files: PluginFiles) {
  const directory = await files.data('secrets')
  return { directory, vault: new CredentialVault(directory, 'plugin') }
}

function visit(options: Options, passwords: PasswordInputs, change: (value: string) => Promise<string>): Promise<Record<string, unknown> | undefined> {
  return (async () => {
    if (!options) return options
    const result: Record<string, unknown> = { ...options }
    for (const [key, value] of Object.entries(options)) {
      const names = passwords.get(key)
      if (!names || !value || typeof value !== 'object' || Array.isArray(value)) continue
      const fields: Record<string, unknown> = { ...value }
      for (const name of names) {
        const field = fields[name]
        if (typeof field === 'string' && field) fields[name] = await change(field)
      }
      result[key] = fields
    }
    return result
  })()
}

/** Replaces plaintext password inputs with sealed tokens. Tokens already present are kept. */
export async function sealOptions<T extends Options>(files: PluginFiles, options: T, passwords: PasswordInputs): Promise<T> {
  if (!options || !passwords.size) return options
  const { directory, vault: store } = await vault(files)
  return await visit(options, passwords, async value => {
    if (isSecretToken(value)) return value
    const id = randomUUID()
    const sealed = await store.seal(id, value)
    await writeFile(join(directory, `${id}.json`), JSON.stringify(sealed), { flag: 'wx', mode: 0o600 })
    return `${secretPrefix}${id}`
  }) as T
}

export async function sealQueue<T extends { options?: Record<string, unknown> }>(files: PluginFiles, queue: T[] | undefined, passwords: PasswordInputs): Promise<T[] | undefined> {
  if (!queue || !passwords.size) return queue
  return Promise.all(queue.map(async item => item.options ? { ...item, options: await sealOptions(files, item.options, passwords) } : item))
}

/** Resolves tokens for one run and returns the revealed values so the caller can redact them from logs. */
export async function revealOptions<T extends Options>(files: PluginFiles, options: T, passwords: PasswordInputs, revealed: Set<string>): Promise<T> {
  if (!options || !passwords.size) return options
  const { directory, vault: store } = await vault(files)
  return await visit(options, passwords, async value => {
    if (!isSecretToken(value)) return value
    const id = value.slice(secretPrefix.length)
    const sealed = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8')) as EncryptedCredential
    const plain = await store.reveal(id, sealed)
    if (plain) revealed.add(plain)
    return plain
  }) as T
}

export function redact(line: string, secrets: ReadonlySet<string>): string {
  let result = line
  for (const secret of secrets) if (secret) result = result.split(secret).join('***')
  return result
}
