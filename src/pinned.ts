/**
 * The shared keep-alive connection pool of every Forgejo call. A host listed in `pinHosts` is connected to its pinned
 * address instead of the one DNS gives (for the lab's own host: the LAN address of the edge, not the hairpin through
 * the router), while the TLS name and the `Host` header stay the public name, so the certificate verifies normally.
 * @module @deepseek-ai/dsh-forge-forgejo/pinned
 */

import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns'
import { isIP } from 'node:net'
import { Agent, fetch as undiciFetch } from 'undici'

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
type LookupOptions = { all?: boolean; family?: number }

/** What `Agent` needs from the pool: dispatch for `fetch`, and a close. */
export interface Pool {
  readonly dispatcher: Agent
  /** The `fetch` that sends through the pool. */
  readonly fetch: typeof fetch
  close(): Promise<void>
}

/**
 * Create the pool.
 * @param pins - host (without port) to the IP address its connections go to.
 * @param resolve - the lookup for every other host; tests replace it.
 * @returns the pool.
 */
export function createPool(pins: Readonly<Record<string, string>>, resolve: typeof dnsLookup = dnsLookup): Pool {
  const lower = new Map(Object.entries(pins).map(([host, address]) => [host.toLowerCase(), address]))
  const lookup = (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    const address = lower.get(hostname.toLowerCase())
    if (address === undefined) {
      resolve(hostname, options as never, callback as never)
      return
    }
    const family = isIP(address)
    if (options.all === true) callback(null, [{ address, family }])
    else callback(null, address, family)
  }
  const dispatcher = new Agent({ connect: { lookup: lookup as never }, keepAliveTimeout: 60_000, connections: 8 })
  return {
    dispatcher,
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      await undiciFetch(input as string, { ...init, dispatcher } as never)) as unknown as typeof fetch,
    close: async () => { await dispatcher.close() },
  }
}
