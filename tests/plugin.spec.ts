import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import ForgeService from '@deepseek-ai/dsh-experimental-forge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ForgeForgejo from '../src/index.ts'

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

/** Values the stub credential store answers with, by reference name. */
let credentials: Record<string, string> = {}

async function forge(): Promise<Context> {
  credentials = {}
  ctx = new Context()
  await ctx.plugin(ForgeService)
  ctx.provide('credentials', {
    resolve: (ref: string) => Promise.resolve(credentials[ref] === undefined ? undefined : { value: credentials[ref], source: 'file' }),
  } as never)
  return ctx
}

describe('forge-forgejo plugin', () => {
  it('registers the Forgejo provider for the configured hosts and unregisters it with its fiber', async () => {
    const context = await forge()
    const fiber = context.plugin(ForgeForgejo, { hosts: ['Git.Example.test'] })
    await fiber
    expect(context.forge.changeRequestFromUrl('https://git.example.test/owner/app/pulls/6')).toEqual({
      repository: { forge: 'forgejo', host: 'git.example.test', owner: 'owner', name: 'app' }, number: 6,
    })
    expect(context.forge.describe('forgejo')).toEqual({ forge: 'forgejo', label: 'Forgejo', changeRequestNoun: 'pull-request' })
    await fiber.dispose()
    expect(context.forge.changeRequestFromUrl('https://git.example.test/owner/app/pulls/6')).toBeUndefined()
  })

  it('waits for the credential store before it registers', async () => {
    ctx = new Context()
    await ctx.plugin(ForgeService)
    const fiber = ctx.plugin(ForgeForgejo, { hosts: ['h.test'] })
    expect(ctx.forge.changeRequestFromUrl('https://h.test/o/r/pulls/1')).toBeUndefined()
    ctx.provide('credentials', { resolve: () => Promise.resolve(undefined) } as never)
    await fiber
    expect(ctx.forge.changeRequestFromUrl('https://h.test/o/r/pulls/1')).toEqual({
      repository: { forge: 'forgejo', host: 'h.test', owner: 'o', name: 'r' }, number: 1,
    })
  })

  it('reads each token from its file at every request and provides the issue service', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgejo-tokens-'))
    writeFileSync(join(dir, 'read'), 'read-one\n')
    writeFileSync(join(dir, 'write'), 'write-one\n')
    const seen: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      seen.push(`${init.method ?? 'GET'} ${(init.headers as Record<string, string>).authorization ?? ''}`)
      return new Response('[]', { status: 200 })
    })
    try {
      const context = await forge()
      await context.plugin(ForgeForgejo, { hosts: ['h.test'], readTokenFile: join(dir, 'read'), writeTokenFile: join(dir, 'write') })
      const repository = { host: 'h.test', owner: 'o', name: 'r' }
      const signal = new AbortController().signal
      await context.forgejoIssues.list(repository, signal)
      writeFileSync(join(dir, 'read'), 'read-two\n')
      await context.forgejoIssues.list(repository, signal)
      await context.forgejoIssues.comment(repository, 1, 'x', signal)
      expect(seen).toEqual(['GET token read-one', 'GET token read-two', 'POST token write-one'])
    } finally {
      vi.unstubAllGlobals()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves the read and write tokens from their own credentials at every request', async () => {
    const seen: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      seen.push(`${init.method ?? 'GET'} ${(init.headers as Record<string, string>).authorization ?? ''}`)
      return new Response('[]', { status: 200 })
    })
    try {
      const context = await forge()
      credentials = { FORGEJO_READ: 'read-one', FORGEJO_WRITE: 'write-one' }
      await context.plugin(ForgeForgejo, { hosts: ['h.test'], readTokenEnv: 'FORGEJO_READ', writeTokenEnv: 'FORGEJO_WRITE' })
      const repository = { host: 'h.test', owner: 'o', name: 'r' }
      const signal = new AbortController().signal
      await context.forgejoIssues.list(repository, signal)
      credentials['FORGEJO_READ'] = 'read-two'
      await context.forgejoIssues.list(repository, signal)
      await context.forgejoIssues.comment(repository, 1, 'x', signal)
      expect(seen).toEqual(['GET token read-one', 'GET token read-two', 'POST token write-one'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    [{}, 'hosts'],
    [{ hosts: ['h.test'], readTokenEnv: ' ' }, 'forge-forgejo: readTokenEnv must not be empty'],
    [{ hosts: ['h.test'], writeTokenFile: '/w', writeTokenEnv: 'W' }, 'forge-forgejo: set writeTokenFile or writeTokenEnv, not both'],
    [{ hosts: [] }, 'forge-forgejo: hosts must list at least one host'],
    [{ hosts: ['https://git.example.test'] }, 'forge-forgejo: invalid host "https://git.example.test"'],
    [{ hosts: ['h.test'], tokenEnv: ' ' }, 'forge-forgejo: tokenEnv must not be empty'],
    [{ hosts: ['h.test'], readTokenFile: ' ' }, 'forge-forgejo: readTokenFile must not be empty'],
    [{ hosts: ['h.test'], timeoutMs: 0 }, 'forge-forgejo: timeoutMs must be a positive integer no greater than 2147483647'],
    [{ hosts: ['h.test'], maxCommits: 0 }, 'forge-forgejo: maxCommits must be a positive safe integer'],
    [{ hosts: ['h.test'], maxActivityItems: 0 }, 'forge-forgejo: maxActivityItems must be a positive safe integer'],
  ])('refuses the configuration %j', async (config, message) => {
    const context = await forge()
    await expect(context.plugin(ForgeForgejo, config as ForgeForgejo.Config)).rejects.toThrow(message)
  })
})
