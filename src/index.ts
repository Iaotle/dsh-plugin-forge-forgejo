/**
 * Registers the Forgejo provider of `ctx.forge`, which reads and writes pull requests on the Forgejo hosts it is
 * configured for through their REST API with one access token.
 */

import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-experimental-forge'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { isIP } from 'node:net'
import { createPool } from './pinned.ts'
import { ForgejoApi } from './api.ts'
import type { Kept, TokenAccess, TokenSource } from './api.ts'
import { ForgejoIssues } from './issues.ts'
import { ForgejoProvider } from './provider.ts'

export type * from './issues.ts'
export { ForgejoIssues } from './issues.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Issues of the repositories on the configured Forgejo hosts, read and written with the same tokens as the provider. */
    forgejoIssues: ForgejoIssues
  }
}

export const name = 'forge-forgejo'
// The credential store is required, not read through an optional lookup: it becomes visible only once it has loaded
// (vault references included), and a provider that started earlier would answer its first reads with no token.
export const inject = ['forge', 'credentials']

/** Served hosts, the access token's credential, and read limits. */
export interface Config {
  /** Host names this provider serves, such as `git.example.com`, with the HTTPS port when it is not 443; required. */
  hosts: string[]
  /** Name of the credential that holds the access token, resolved at each request. */
  tokenEnv?: string
  /** File holding the token for reads (a `GET`), read again at every request; falls back to `readTokenEnv`, then `tokenEnv`. */
  readTokenFile?: string
  /** File holding the token for writes (comments, closing, labels, creating, reviews), read at every request; else `writeTokenEnv`. */
  writeTokenFile?: string
  /** Name of the credential that holds the token for reads, resolved at each request; overrides `tokenEnv` for reads. */
  readTokenEnv?: string
  /** Name of the credential that holds the token for writes, resolved at each request; overrides `tokenEnv` for writes. */
  writeTokenEnv?: string
  /** Host (no port) to the IP its API connections go to; TLS and `Host` keep the public name: `{ 'git.example.com': '192.168.0.200' }`. */
  pinHosts?: Record<string, string>
  /** Deadline in milliseconds for one request. */
  timeoutMs?: number
  /** Largest response body in bytes. */
  maxResponseBytes?: number
  /** Most review threads one review read returns, which reports itself truncated past it. */
  maxReviewThreads?: number
  /** Most activity items one activity read returns, and most timeline entries a status read scans, the latest ones when there are more. */
  maxActivityItems?: number
  /** Most commits one pull request commit listing returns, the oldest ones when there are more. */
  maxCommits?: number
  /** Most requests one status fetch runs at once. */
  maxConcurrentRequests?: number
  /** Most pull requests one viewer list returns. */
  maxViewerItems?: number
  /**
   * Poll interval in milliseconds while a pull request's checks run, in place of the forge registry's. Set it only when
   * the hosts' webhooks for Actions runs and jobs refresh the watched pull requests, so polls only catch a lost delivery.
   */
  checksIntervalMs?: number
  /** Poll interval in milliseconds for an open pull request whose checks have settled, in place of the registry's; same condition. */
  idleIntervalMs?: number
}

export const Config: z<Config> = z.object({
  hosts: z.array(z.string()).required(),
  tokenEnv: z.string().default('FORGEJO_TOKEN'),
  readTokenFile: z.string(),
  writeTokenFile: z.string(),
  readTokenEnv: z.string(),
  writeTokenEnv: z.string(),
  pinHosts: z.dict(z.string()),
  timeoutMs: z.number().default(30_000),
  maxResponseBytes: z.number().default(16_777_216),
  maxReviewThreads: z.number().default(1_000),
  maxActivityItems: z.number().default(100),
  maxCommits: z.number().default(250),
  maxConcurrentRequests: z.number().default(4),
  maxViewerItems: z.number().default(50),
  checksIntervalMs: z.number(),
  idleIntervalMs: z.number(),
})

/** Reads kept for the process, shared by every profile's provider so a read made for one answers the others. */
const KEPT = new Map<string, Kept>()

const pools = new Map<string, { pool: ReturnType<typeof createPool>; users: number }>()

/** The connection pool of these pins, shared by every profile that uses them and closed with the last one. */
function acquirePool(pins: Record<string, string>) {
  const id = JSON.stringify(Object.entries(pins).sort())
  const entry = pools.get(id) ?? { pool: createPool(pins), users: 0 }
  pools.set(id, entry)
  entry.users += 1
  return {
    fetch: entry.pool.fetch,
    release: () => {
      entry.users -= 1
      if (entry.users > 0) return
      pools.delete(id)
      void entry.pool.close()
    },
  }
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i

export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.hosts.length === 0) throw new Error('forge-forgejo: hosts must list at least one host')
  for (const host of resolved.hosts) {
    if (!HOST.test(host)) throw new Error(`forge-forgejo: invalid host ${JSON.stringify(host)}`)
  }
  if (resolved.tokenEnv.trim().length === 0) throw new Error('forge-forgejo: tokenEnv must not be empty')
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`forge-forgejo: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  for (const key of ['maxResponseBytes', 'maxReviewThreads', 'maxActivityItems', 'maxCommits', 'maxConcurrentRequests', 'maxViewerItems'] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) throw new Error(`forge-forgejo: ${key} must be a positive safe integer`)
  }
  for (const key of ['readTokenFile', 'writeTokenFile', 'readTokenEnv', 'writeTokenEnv'] as const) {
    if (config[key] !== undefined && config[key].trim().length === 0) throw new Error(`forge-forgejo: ${key} must not be empty`)
  }
  for (const access of ['read', 'write'] as const) {
    if (config[`${access}TokenFile`] !== undefined && config[`${access}TokenEnv`] !== undefined) {
      throw new Error(`forge-forgejo: set ${access}TokenFile or ${access}TokenEnv, not both`)
    }
  }
  for (const [host, address] of Object.entries(config.pinHosts ?? {})) {
    if (!resolved.hosts.includes(host)) throw new Error(`forge-forgejo: pinHosts names ${JSON.stringify(host)}, which is not in hosts`)
    if (isIP(address) === 0) throw new Error(`forge-forgejo: pinHosts address for ${host} must be an IP address`)
  }
  const refs: Record<TokenAccess, CredentialRef> = {
    read: credentialRef(config.readTokenEnv ?? resolved.tokenEnv),
    write: credentialRef(config.writeTokenEnv ?? resolved.tokenEnv),
  }
  const files: Record<TokenAccess, string | undefined> = { read: config.readTokenFile, write: config.writeTokenFile }
  const token: TokenSource = async (access) => {
    const file = files[access]
    if (file === undefined) return (await ctx.credentials.resolve(refs[access]))?.value
    // A missing or unreadable file is no token, so the request fails as unauthenticated without naming the file's content.
    const text = await readFile(file, 'utf8').catch(() => undefined)
    const trimmed = text?.trim()
    return trimmed === undefined || trimmed === '' ? undefined : trimmed
  }
  // Without pins the global fetch already keeps connections alive; the pool exists to pin a host to its LAN address.
  const pinned = Object.keys(config.pinHosts ?? {}).length > 0
  const pool = pinned ? acquirePool(config.pinHosts ?? {}) : undefined
  if (pool !== undefined) ctx.effect(() => pool.release, 'forge-forgejo: connection pool')
  const api = new ForgejoApi(token, resolved, pool?.fetch, KEPT)
  const pollIntervals = {
    ...config.checksIntervalMs === undefined ? {} : { checksIntervalMs: config.checksIntervalMs },
    ...config.idleIntervalMs === undefined ? {} : { idleIntervalMs: config.idleIntervalMs },
  }
  ctx.forge.register(new ForgejoProvider(api, resolved.hosts, resolved, pollIntervals))
  ctx.provide('forgejoIssues', new ForgejoIssues(api))
}
