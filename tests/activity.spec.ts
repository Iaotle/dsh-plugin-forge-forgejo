import { changeRequestKey } from '@deepseek-ai/dsh-experimental-forge'
import { describe, expect, it } from 'vitest'
import { fakeHost, HEAD, OLD, pull, ref, repo, user } from './fake.ts'

const signal = new AbortController().signal
const base = 'repos/owner/app'

const entry = (id: number, type: string, over: Record<string, unknown> = {}) => ({
  id, type, user: user('bob'), body: '', html_url: `https://x/c${id}`, created_at: `2026-01-02T00:00:${String(id % 60).padStart(2, '0')}Z`, ...over,
})
const push = (id: number, ids: string[], force = false) => entry(id, 'pull_push', { body: JSON.stringify({ is_force_push: force, commit_ids: ids }) })
const commit = (sha: string, message: string) => ({ sha, commit: { message, author: { name: 'bob', date: 'd' } }, author: { login: 'bob' } })

const timeline = [
  entry(1, 'comment', { body: 'first' }),
  push(2, [HEAD]),
  push(3, [OLD], true),
  entry(4, 'review', { review_id: 11, body: 'please fix' }),
  entry(5, 'review_request', { assignee: user('dave') }),
  entry(6, 'review_request', { assignee: user('dave'), removed_assignee: true }),
  entry(7, 'change_title', { old_title: 'Change app', new_title: 'WIP: Change app' }),
  entry(8, 'change_title', { old_title: 'WIP: Change app', new_title: 'Change app' }),
  entry(9, 'change_title', { old_title: 'Change app', new_title: 'Rename app' }),
  entry(10, 'pull_scheduled_merge'),
  entry(12, 'pull_cancel_scheduled_merge'),
  entry(13, 'label', { body: '1', label: { name: 'bug' } }),
  entry(14, 'label', { body: '', label: { name: 'bug' } }),
  entry(15, 'assignees', { assignee: user('carol') }),
  entry(16, 'change_target_branch', { old_ref: 'main', new_ref: 'next' }),
  entry(17, 'delete_branch', { old_ref: 'feature' }),
  entry(18, 'lock'),
  entry(19, 'unlock'),
  entry(20, 'dismiss_review'),
  entry(21, 'pull_ref', { ref_issue: { number: 9 } }),
  entry(22, 'commit_ref'),
  entry(23, 'code'),
  entry(24, 'close'),
  entry(25, 'reopen'),
  entry(26, 'merge_pull', { user: null }),
]

const reviews = [{
  id: 11, user: user('bob'), state: 'REQUEST_CHANGES', comments_count: 3, html_url: 'https://x/r11', commit_id: HEAD, submitted_at: 's',
}]

function routes(over: Parameters<typeof fakeHost>[0] = {}): Parameters<typeof fakeHost>[0] {
  return {
    'GET user': { body: user('carol') },
    [`GET ${base}`]: { body: repo },
    [`GET ${base}/pulls/7`]: { body: pull() },
    [`GET ${base}/branches/main`]: { body: { required_approvals: 0, enable_status_check: false, user_can_merge: true } },
    [`GET ${base}/commits/${HEAD}/status`]: { body: { state: 'pending', total_count: 1, statuses: [
      { context: 'ci / build (pull_request)', status: 'pending', target_url: '/owner/app/actions/runs/4/jobs/0' },
    ] } },
    [`GET ${base}/actions/runs`]: { body: { workflow_runs: [] } },
    [`GET ${base}/pulls/7/reviews`]: { body: reviews },
    [`GET ${base}/pulls/7/reviews/11/comments`]: { body: [] },
    [`GET ${base}/pulls/7/commits`]: { body: [commit(HEAD, 'Second\n\nbody'), commit(OLD, 'First'), commit('d'.repeat(40), 'Opening')] },
    [`GET ${base}/issues/3`]: { status: 404, body: {} },
    [`GET ${base}/issues/99`]: { status: 404, body: {} },
    [`GET ${base}/issues/7/timeline`]: { body: timeline },
    ...over,
  }
}

describe('ForgejoProvider activity', () => {
  it('maps the timeline, reviews, pushes and opening commits to activity items', async () => {
    const { provider } = fakeHost(routes())
    const activity = await provider.readActivity(ref, signal)
    if ('code' in activity) throw new Error(activity.message)
    expect(activity).toMatchObject({ truncated: false, viewerCanComment: true })
    const kinds = activity.items.map(item => item.kind)
    expect(kinds).toEqual([
      'comment', 'commit', 'force-pushed', 'commit', 'commit', 'review', 'review-requested', 'other', 'converted-to-draft',
      'ready-for-review', 'renamed', 'auto-merge-enabled', 'auto-merge-disabled', 'other', 'other', 'other', 'other', 'other', 'other',
      'other', 'other', 'other', 'closed', 'reopened', 'merged',
    ])
    expect(activity.items[3]).toMatchObject({ kind: 'commit', sha: 'd'.repeat(40), title: 'Opening', actor: { login: 'alice' } })
    expect(activity.items[1]).toMatchObject({ kind: 'commit', sha: HEAD, title: 'Second' })
    expect(activity.items[5]).toMatchObject({
      kind: 'review', verdict: 'changes-requested', body: 'please fix', comments: 3, url: 'https://x/r11', actor: { login: 'bob', avatarUrl: 'https://git.example.test/avatars/bob' },
    })
    expect(activity.items[6]).toMatchObject({ kind: 'review-requested', reviewer: 'dave' })
    expect(activity.items[10]).toMatchObject({ kind: 'renamed', from: 'Change app', to: 'Rename app' })
    expect(activity.items.filter(item => item.kind === 'other').map(item => 'text' in item && item.text)).toEqual([
      'removed the review request for dave', 'added the label bug', 'removed the label bug', 'assigned carol',
      'changed the base branch from main to next', 'deleted the branch feature', 'locked the conversation', 'unlocked the conversation',
      'dismissed a review', 'mentioned this in #9',
    ])
    expect(activity.items.at(-1)).toMatchObject({ kind: 'merged', actor: null })
  })

  it('reads only the last pages of a long timeline and reports it truncated', async () => {
    const long = Array.from({ length: 230 }, (_, index) => entry(index + 1, 'comment', { body: `c${index + 1}` }))
    const { provider, calls } = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: long } }))
    const activity = await provider.readActivity(ref, signal)
    if ('code' in activity) throw new Error(activity.message)
    expect(activity.truncated).toBe(true)
    expect(activity.items).toHaveLength(100)
    expect(activity.items[0]).toMatchObject({ body: 'c131' })
    expect(activity.items.at(-1)).toMatchObject({ body: 'c230' })
    expect(calls.filter(call => call.path.includes('/timeline')).map(call => /page=(\d+)/.exec(call.path)?.[1])).toEqual(['1', '3', '4', '5'])
  })

  it('reads the pages of a host that serves fewer entries than asked, and stops at an empty first page', async () => {
    const entries = Array.from({ length: 60 }, (_, index) => entry(index + 1, 'comment', { body: `c${index + 1}` }))
    const small = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: entries } }), 'secret', 20)
    const read = await small.provider.readActivity(ref, signal)
    if ('code' in read) throw new Error(read.message)
    expect(read.items.filter(item => item.kind === 'comment')).toHaveLength(60)
    expect(read.truncated).toBe(false)
    const empty = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: [], headers: { 'x-total-count': '5' } } }))
    const none = await empty.provider.readActivity(ref, signal)
    if ('code' in none) throw new Error(none.message)
    expect(none.items.map(item => item.kind)).toEqual(['commit', 'commit', 'commit'])
    expect(empty.calls.filter(call => call.path.includes('/timeline'))).toHaveLength(1)
  })

  it('reads a long timeline from its start when the host reports no total', async () => {
    const long = Array.from({ length: 120 }, (_, index) => entry(index + 1, 'comment', { body: `c${index + 1}` }))
    const { provider } = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: long } }), 'secret', 50, false)
    const activity = await provider.readActivity(ref, signal)
    if ('code' in activity) throw new Error(activity.message)
    expect(activity.truncated).toBe(true)
    expect(activity.items[0]).toMatchObject({ body: 'c1' })
  })

  it('tells whether the viewer may comment', async () => {
    const may = async (repository: Record<string, unknown>, locked: boolean) => {
      const { provider } = fakeHost(routes({
        [`GET ${base}`]: { body: { ...repo, ...repository } }, [`GET ${base}/pulls/7`]: { body: pull({ is_locked: locked }) },
      }))
      const activity = await provider.readActivity(ref, signal)
      return 'code' in activity ? activity.message : activity.viewerCanComment
    }
    expect(await may({ archived: true }, false)).toBe(false)
    expect(await may({ permissions: { admin: false, push: false, pull: true } }, true)).toBe(false)
    expect(await may({}, true)).toBe(true)
  })

  it('reports why the activity could not be read', async () => {
    const missing = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { status: 404, body: { message: 'gone' } } }))
    expect(await missing.provider.readActivity(ref, signal)).toEqual({ code: 'not-found', message: 'gone' })
    const garbled = fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: [{ id: 'x' }] } }))
    expect(await garbled.provider.readActivity(ref, signal)).toMatchObject({ code: 'unavailable' })
    const other = fakeHost(routes())
    expect(await other.provider.readActivity({ ...ref, repository: { ...ref.repository, host: 'elsewhere.test' } }, signal))
      .toMatchObject({ code: 'unavailable' })
  })
})

describe('ForgejoProvider activity details', () => {
  const read = async (timeline: unknown[], over: Parameters<typeof fakeHost>[0] = {}) => {
    const activity = await fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: timeline }, ...over })).provider.readActivity(ref, signal)
    if ('code' in activity) throw new Error(activity.message)
    return activity.items
  }

  it('names no commit for a force push and places the commits no push names after it', async () => {
    const items = await read([entry(1, 'comment'), push(2, [OLD, HEAD], true), entry(3, 'comment')])
    expect(items.map(item => item.kind)).toEqual(['comment', 'force-pushed', 'commit', 'commit', 'commit', 'comment'])
  })

  it('gives each review the decision the review list holds, and a comment when the list lacks it', async () => {
    const reviewList = [
      { id: 11, user: user('a'), state: 'APPROVED', comments_count: 0, commit_id: HEAD },
      { id: 12, user: user('b'), state: 'COMMENT', comments_count: 2, commit_id: HEAD },
      { id: 13, user: user('c'), state: 'APPROVED', dismissed: true, comments_count: 0, commit_id: HEAD },
    ]
    const items = await read([11, 12, 13, 14].map(id => entry(id, 'review', { review_id: id })), { [`GET ${base}/pulls/7/reviews`]: { body: reviewList } })
    expect(items.filter(item => item.kind === 'review').map(item => item.kind === 'review' && [item.verdict, item.comments]))
      .toEqual([['approved', 0], ['commented', 2], ['dismissed', 0], ['commented', 0]])
    const failed = await read([entry(1, 'review', { review_id: 11, body: 'text' })], { [`GET ${base}/pulls/7/reviews`]: { status: 500, body: {} } })
    expect(failed.find(item => item.kind === 'review')).toMatchObject({ verdict: 'commented', body: 'text' })
  })

  it('keeps the activity when the commit list cannot be read, without titles or opening commits', async () => {
    const items = await read([push(1, [HEAD])], { [`GET ${base}/pulls/7/commits`]: { status: 500, body: {} } })
    expect(items).toMatchObject([{ kind: 'commit', sha: HEAD, title: '' }])
  })

  it('tells a draft marker toggle from a rename between two draft spellings', async () => {
    const items = await read([
      entry(1, 'change_title', { old_title: 'WIP: x', new_title: '[WIP] x' }), entry(2, 'change_title', { old_title: 'x', new_title: '[WIP] x' }),
    ])
    expect(items.filter(item => item.kind !== 'commit').map(item => item.kind)).toEqual(['renamed', 'converted-to-draft'])
  })

  it('names the repository of a mention from another one', async () => {
    const items = await read([
      entry(1, 'pull_ref', { ref_issue: { number: 9, repository: { full_name: 'owner/app' } } }),
      entry(2, 'issue_ref', { ref_issue: { number: 10, repository: { full_name: 'other/lib' } } }),
    ])
    expect(items.filter(item => item.kind === 'other')).toMatchObject([{ text: 'mentioned this in #9' }, { text: 'mentioned this in other/lib#10' }])
  })
})

describe('ForgejoProvider addComment', () => {
  it('posts the comment to the issue comments', async () => {
    const { provider, calls } = fakeHost(routes({ [`POST ${base}/issues/7/comments`]: { status: 201, body: { id: 1 } } }))
    expect(await provider.addComment(ref, 'hello', signal)).toBeUndefined()
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `${base}/issues/7/comments`, body: { body: 'hello' } })
  })

  it('reports a refusal, a rejected token, and an unserved host', async () => {
    const refused = fakeHost(routes({ [`POST ${base}/issues/7/comments`]: { status: 403, body: { message: 'locked' } } }))
    expect(await refused.provider.addComment(ref, 'x', signal)).toEqual({ code: 'failed', message: 'locked' })
    const down = fakeHost(routes({ [`POST ${base}/issues/7/comments`]: { status: 500, body: { message: 'boom' } } }))
    expect(await down.provider.addComment(ref, 'x', signal)).toMatchObject({ code: 'unknown' })
    expect(await down.provider.addComment({ ...ref, repository: { ...ref.repository, host: 'elsewhere.test' } }, 'x', signal))
      .toMatchObject({ code: 'failed' })
  })
})

describe('ForgejoProvider automatic merge', () => {
  const merge = `${base}/pulls/7/merge`

  it('schedules the merge for the confirmed head with the chosen method', async () => {
    const { provider, calls } = fakeHost(routes({ [`POST ${merge}`]: { status: 201 } }))
    expect(await provider.setAutoMerge(ref, { enabled: true, method: 'squash', headSha: HEAD }, signal)).toBeUndefined()
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: merge, body: { Do: 'squash', merge_when_checks_succeed: true, head_commit_id: HEAD } })
  })

  it('refuses once the head moved, and reports a refusal of the host', async () => {
    const { provider, calls } = fakeHost(routes({ [`POST ${merge}`]: { status: 201 } }))
    expect(await provider.setAutoMerge(ref, { enabled: true, method: 'merge', headSha: OLD }, signal)).toMatchObject({ code: 'stale' })
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    const refused = fakeHost(routes({ [`POST ${merge}`]: { status: 405, body: { message: 'PR not in mergeable state' } } }))
    expect(await refused.provider.setAutoMerge(ref, { enabled: true, method: 'merge', headSha: HEAD }, signal))
      .toEqual({ code: 'failed', message: 'PR not in mergeable state' })
    await expect(refused.provider.setAutoMerge(ref, { enabled: true, method: 'merge', headSha: 'short' }, signal)).rejects.toThrow('invalid head commit')
  })

  it('cancels the scheduled merge', async () => {
    const { provider, calls } = fakeHost(routes({ [`DELETE ${merge}`]: { status: 204 } }))
    expect(await provider.setAutoMerge(ref, { enabled: false }, signal)).toBeUndefined()
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: merge })
    const none = fakeHost(routes({ [`DELETE ${merge}`]: { status: 404, body: { message: 'not scheduled' } } }))
    expect(await none.provider.setAutoMerge(ref, { enabled: false }, signal)).toEqual({ code: 'failed', message: 'not scheduled' })
  })

  const snapshotOf = async (host: ReturnType<typeof fakeHost>) => {
    const snapshot = (await host.provider.fetch([ref], signal)).get(changeRequestKey(ref))
    if (snapshot === undefined || 'code' in snapshot) throw new Error('no snapshot')
    return snapshot
  }

  it('offers the automatic merge while checks run, and shows who scheduled it', async () => {
    const off = await snapshotOf(fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: [entry(1, 'pull_scheduled_merge'), entry(2, 'pull_cancel_scheduled_merge')] } })))
    expect(off.autoMerge).toEqual({ enabled: false, method: null, enabledBy: null, canEnable: true, canDisable: false })
    const on = await snapshotOf(fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { body: [entry(1, 'pull_scheduled_merge')] } })))
    expect(on.autoMerge).toEqual({ enabled: true, method: null, enabledBy: 'bob', canEnable: false, canDisable: true })
  })

  it('does not offer it for a pull request that can merge now, a draft, or a user who may not merge', async () => {
    const green = { state: 'success', total_count: 1, statuses: [{ context: 'ci / build (pull_request)', status: 'success' }] }
    const ready = await snapshotOf(fakeHost(routes({ [`GET ${base}/commits/${HEAD}/status`]: { body: green }, [`GET ${base}/pulls/7/reviews`]: { body: [] } })))
    expect(ready.autoMerge).toMatchObject({ canEnable: false })
    const draft = await snapshotOf(fakeHost(routes({ [`GET ${base}/pulls/7`]: { body: pull({ draft: true }) } })))
    expect(draft.autoMerge).toMatchObject({ canEnable: false })
    const guest = await snapshotOf(fakeHost(routes({ [`GET ${base}/branches/main`]: { body: { user_can_merge: false } } })))
    expect(guest.autoMerge).toMatchObject({ canEnable: false })
    const own = await snapshotOf(fakeHost(routes({
      [`GET ${base}/branches/main`]: { body: { user_can_merge: false } },
      [`GET ${base}/issues/7/timeline`]: { body: [entry(1, 'pull_scheduled_merge', { user: user('carol') })] },
    })))
    expect(own.autoMerge).toMatchObject({ enabled: true, enabledBy: 'carol', canDisable: true })
  })

  it('leaves the automatic merge out while the timeline cannot be read, and reads a merged pull request no timeline', async () => {
    const unread = await snapshotOf(fakeHost(routes({ [`GET ${base}/issues/7/timeline`]: { status: 500, body: { message: 'down' } } })))
    expect(unread).not.toHaveProperty('autoMerge')
    const merged = fakeHost(routes({ [`GET ${base}/pulls/7`]: { body: pull({ merged: true, state: 'closed' }) } }))
    expect((await snapshotOf(merged)).autoMerge).toMatchObject({ enabled: false, canEnable: false, canDisable: false })
    expect(merged.calls.some(call => call.path.includes('/timeline'))).toBe(false)
  })

  it('reads the timeline again when the pull request was updated', async () => {
    let updated = '2026-01-02T00:00:00Z'
    const host = fakeHost(routes({ [`GET ${base}/pulls/7`]: () => ({ body: pull({ updated_at: updated }) }) }))
    const timelineReads = () => host.calls.filter(call => call.path.includes('/timeline')).length
    await snapshotOf(host)
    await snapshotOf(host)
    expect(timelineReads()).toBe(1)
    updated = '2026-01-03T00:00:00Z'
    await snapshotOf(host)
    expect(timelineReads()).toBe(2)
  })

  it('reads the timeline again only once the pull request changed, and after the user changes the schedule', async () => {
    const host = fakeHost(routes({ [`POST ${merge}`]: { status: 201 } }))
    const timelineReads = () => host.calls.filter(call => call.path.includes('/timeline')).length
    await snapshotOf(host)
    await snapshotOf(host)
    expect(timelineReads()).toBe(1)
    await host.provider.setAutoMerge(ref, { enabled: true, method: 'merge', headSha: HEAD }, signal)
    await snapshotOf(host)
    expect(timelineReads()).toBe(2)
  })
})
