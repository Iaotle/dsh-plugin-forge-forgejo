import { describe, expect, it } from 'vitest'
import { ForgejoApi } from '../src/api.ts'
import { ForgejoIssues } from '../src/issues.ts'
import { HOST } from './fake.ts'

const signal = new AbortController().signal
const repository = { host: HOST, owner: 'iaotle', name: 'todo' }
const labels = [{ id: 3, name: 'bug', color: 'ff0000' }, { id: 4, name: 'ui', color: null }]

const node = (number: number, over: Record<string, unknown> = {}) => ({
  number, html_url: `https://${HOST}/iaotle/todo/issues/${String(number)}`, title: `Issue ${String(number)}`, body: 'text', state: 'open',
  user: { login: 'claude' }, assignees: [], labels: [labels[0]], comments: 2, created_at: 'c', updated_at: 'u', pull_request: null, ...over,
})

/** A Forgejo that records each request with the token it carried: `read-t` for reads, `write-t` for writes. */
function host() {
  const calls: { method: string; path: string; token: string; body: unknown }[] = []
  const transport = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const path = url.pathname.replace('/api/v1/', '')
    const token = (init?.headers as Record<string, string>).authorization ?? ''
    calls.push({ method, path, token, body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined })
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
      status, headers: Array.isArray(body) ? { 'x-total-count': String(body.length) } : {},
    })
    if (method === 'GET' && path === 'repos/iaotle/todo/issues') return json([node(1), node(2, { pull_request: {} })])
    if (method === 'GET' && path === 'repos/iaotle/todo/issues/1') return json(node(1))
    if (method === 'GET' && path === 'repos/iaotle/todo/issues/1/comments') {
      return json([{ id: 9, body: 'hi', user: { login: 'bob' }, created_at: 't', html_url: 'u' }])
    }
    if (method === 'GET' && path === 'repos/iaotle/todo/labels') return json(labels)
    if (method === 'GET' && path === 'repos/iaotle/todo/issues/1/labels') return json([labels[0], labels[1]])
    if (method === 'POST' && path === 'repos/iaotle/todo/issues/1/comments') return json({ id: 77 }, 201)
    if (method === 'PATCH' && path === 'repos/iaotle/todo/issues/1') return json(node(1, { state: 'closed' }))
    if (method === 'POST' && path === 'repos/iaotle/todo/issues/1/labels') return json([labels[0], labels[1]])
    if (method === 'DELETE' && path === 'repos/iaotle/todo/issues/1/labels/3') return new Response(null, { status: 204 })
    if (method === 'POST' && path === 'repos/iaotle/todo/issues') return json(node(5, { title: 'New' }), 201)
    return json({ message: `no route ${method} ${path}` }, 404)
  }) as typeof fetch
  const api = new ForgejoApi(async access => `${access === 'read' ? 'read' : 'write'}-t`, { timeoutMs: 5_000, maxResponseBytes: 1_000_000 }, transport)
  return { calls, issues: new ForgejoIssues(api) }
}

describe('Forgejo issues', () => {
  it('lists open issues without pull requests, reading with the read token', async () => {
    const { calls, issues } = host()
    const list = await issues.list(repository, signal)
    expect(list).toMatchObject({ ok: true, value: [{ number: 1, title: 'Issue 1', author: 'claude', comments: 2, labels: [{ id: 3, name: 'bug', color: 'ff0000' }] }] })
    if (list.ok) expect(list.value).toHaveLength(1)
    expect(new Set(calls.map(call => call.token))).toEqual(new Set(['token read-t']))
    expect(calls[0]?.path).toBe('repos/iaotle/todo/issues')
  })

  it('reads one issue with its comments and the repository labels', async () => {
    const detail = await host().issues.detail(repository, 1, signal)
    expect(detail).toMatchObject({ ok: true, value: { body: 'text', thread: [{ id: 9, author: 'bob' }], repositoryLabels: [{ name: 'bug' }, { name: 'ui' }] } })
  })

  it('writes with the write token: comment, close, relabel, create', async () => {
    const { calls, issues } = host()
    expect(await issues.comment(repository, 1, 'done', signal)).toEqual({ ok: true, value: { id: 77 } })
    expect((await issues.close(repository, 1, signal)).ok).toBe(true)
    const relabel = await issues.relabel(repository, 1, { add: ['ui'], remove: ['bug'] }, signal)
    expect(relabel.ok).toBe(true)
    expect(await issues.create(repository, { title: 'New', labels: ['bug'] }, signal)).toMatchObject({ ok: true, value: { number: 5 } })
    const writes = calls.filter(call => call.method !== 'GET')
    expect(writes.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST repos/iaotle/todo/issues/1/comments', 'PATCH repos/iaotle/todo/issues/1', 'POST repos/iaotle/todo/issues/1/labels',
      'DELETE repos/iaotle/todo/issues/1/labels/3', 'POST repos/iaotle/todo/issues',
    ])
    expect(new Set(writes.map(call => call.token))).toEqual(new Set(['token write-t']))
    expect(writes[0]?.body).toEqual({ body: 'done' })
    expect(writes[1]?.body).toEqual({ state: 'closed' })
    expect(writes[2]?.body).toEqual({ labels: [4] })
    expect(writes[4]?.body).toEqual({ title: 'New', body: '', labels: [3] })
  })

  it('refuses a label the repository does not define without writing', async () => {
    const { calls, issues } = host()
    const result = await issues.relabel(repository, 1, { add: ['nope'] }, signal)
    expect(result).toMatchObject({ ok: false, failure: { code: 'not-found' } })
    expect(calls.filter(call => call.method !== 'GET')).toEqual([])
  })
})
