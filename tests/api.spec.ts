import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST, fakeHost, repo, user } from './fake.ts'
import { ForgejoApi } from '../src/api.ts'

const signal = () => new AbortController().signal

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('kept reads', () => {
  it('reads the console login once for the process', async () => {
    const { api, calls } = fakeHost({ 'GET user': { body: user('claude') } })
    await api.get(HOST, 'user', signal())
    vi.advanceTimersByTime(24 * 3_600_000)
    await api.get(HOST, 'user', signal())
    expect(calls.filter(call => call.path === 'user')).toHaveLength(1)
  })

  it('does not keep a login read that failed on the network, and keeps a refusal for ten minutes', async () => {
    const { api, calls } = fakeHost({ 'GET user': { status: 401, body: {} } })
    await api.get(HOST, 'user', signal())
    await api.get(HOST, 'user', signal())
    expect(calls).toHaveLength(1)
    vi.advanceTimersByTime(11 * 60_000)
    await api.get(HOST, 'user', signal())
    expect(calls).toHaveLength(2)
  })

  it('does not ask again for the pull list of a repository that answered 404, for three hours', async () => {
    const { api, calls } = fakeHost({})
    await api.get(HOST, 'repos/o/mirror/pulls?state=open&limit=50&page=1', signal())
    await api.get(HOST, 'repos/o/mirror/pulls?state=open&limit=50&page=2', signal())
    await api.get(HOST, 'repos/o/mirror/issues?state=open', signal())
    expect(calls).toHaveLength(2)
    vi.advanceTimersByTime(3 * 3_600_000 + 1)
    await api.get(HOST, 'repos/o/mirror/pulls?state=open', signal())
    expect(calls).toHaveLength(3)
  })

  it('answers repository and branch reads from memory for a minute, and drops them after a write', async () => {
    const { api, calls } = fakeHost({
      'GET repos/o/app': { body: repo }, 'GET repos/o/app/branches/main': { body: { name: 'main' } },
      'POST repos/o/app/issues/1/comments': { status: 201, body: {} },
    })
    await api.get(HOST, 'repos/o/app', signal())
    await api.get(HOST, 'repos/o/app', signal())
    await api.get(HOST, 'repos/o/app/branches/main', signal())
    await api.get(HOST, 'repos/o/app/branches/main', signal())
    expect(calls).toHaveLength(2)
    vi.advanceTimersByTime(61_000)
    await api.get(HOST, 'repos/o/app', signal())
    expect(calls).toHaveLength(3)
    await api.request(HOST, 'repos/o/app/issues/1/comments', signal(), { method: 'POST', json: {} })
    await api.get(HOST, 'repos/o/app', signal())
    expect(calls.filter(call => call.path === 'repos/o/app')).toHaveLength(3)
  })
})

describe('shared reads', () => {
  it('asks once for /user when several providers ask together, and keeps a merged pull request for good', async () => {
    let calls = 0
    const transport = (async (url: string) => {
      calls += 1
      const body = String(url).endsWith('/user') ? { login: 'claude' } : { merged: true }
      await Promise.resolve()
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const kept = new Map()
    const apis = [0, 1, 2].map(() => new ForgejoApi(async () => await Promise.resolve('t'), { timeoutMs: 1000 } as never, transport, kept))
    const signal = new AbortController().signal
    await Promise.all(apis.map(async api => await api.get('git.example.test', 'user', signal)))
    expect(calls).toBe(1)
    await apis[0]!.get('git.example.test', 'repos/o/r/pulls/26', signal)
    await apis[1]!.get('git.example.test', 'repos/o/r/pulls/26', signal)
    expect(calls).toBe(2)
  })
})
