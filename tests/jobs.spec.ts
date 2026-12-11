import type { ForgeJob, ForgeJobId } from '@deepseek-ai/dsh-experimental-forge'
import { describe, expect, it } from 'vitest'
import { fakeHost, HEAD, HOST, ref } from './fake.ts'

const signal = new AbortController().signal

/** Two runs of one commit, as Forgejo starts one per triggering event; the listing comes newest first. */
const runs = { workflow_runs: [
  { id: 38318, index_in_repo: 3, workflow_id: 'ci.yml', event: 'push', status: 'failure', started: 's', stopped: 'e' },
  { id: 38317, index_in_repo: 2, workflow_id: 'ci.yml', event: 'pull_request', status: 'failure', started: 's', stopped: 'e' },
] }

const step = (number: number, name: string, status: string, started = '2026-11-30T02:58:14+01:00', stopped = '2026-11-30T02:58:15+01:00') => ({
  number, name, status, started, stopped,
})

function job(id: number, runId: number, index: number, name: string, status: string, steps: unknown[]) {
  return {
    id, run_id: runId, attempt: 1, name, status, html_url: `https://${HOST}/owner/app/actions/runs/${index}/jobs/0/attempt/1`, steps,
  }
}

function routes() {
  return {
    'GET repos/owner/app/actions/runs': { body: runs },
    'GET repos/owner/app/actions/runs/38317/jobs': { body: [{ id: 42821, run_id: 38317, name: 'test', status: 'failure' }] },
    'GET repos/owner/app/actions/runs/38318/jobs': { body: [{ id: 42823, run_id: 38318, name: 'test', status: 'running' }] },
    'GET repos/owner/app/actions/jobs/42821': {
      body: job(42821, 38317, 2, 'test', 'failure', [step(0, 'Set up job', 'success'), step(1, 'Run tests', 'failure')]),
    },
    'GET repos/owner/app/actions/jobs/42823': {
      body: job(42823, 38318, 3, 'test', 'running', [
        step(0, 'Set up job', 'success'), step(1, 'Run tests', 'waiting', '0001-01-01T00:00:00Z', '0001-01-01T00:00:00Z'),
      ]),
    },
    'GET repos/owner/app/actions/jobs/42821/logs': (call: { path: string }) => ({
      text: call.path.endsWith('?step=1') ? '2026-11-30T01:58:14.9Z  FAIL  tests/sum.spec.ts\n' : '2026-11-30T01:58:13.9Z Runner received task\n',
    }),
  }
}

describe('ForgejoProvider jobs', () => {
  it('lists every job of the commit oldest run first, with its run, event, attempt and steps', async () => {
    const { provider, calls } = fakeHost(routes())
    const jobs = await provider.jobs(ref, HEAD, signal) as readonly ForgeJob[]
    expect(jobs.map(each => [each.id, each.runId, each.event, each.state])).toEqual([
      ['42821', '38317', 'pull_request', 'failure'], ['42823', '38318', 'push', 'pending'],
    ])
    expect(jobs[0]).toMatchObject({
      name: 'test', workflow: 'ci.yml', attempt: 1, url: `https://${HOST}/owner/app/actions/runs/2/jobs/0/attempt/1`,
      startedAt: '2026-11-30T02:58:14+01:00', completedAt: '2026-11-30T02:58:15+01:00',
      steps: [{ number: 0, name: 'Set up job', state: 'success' }, { number: 1, name: 'Run tests', state: 'failure' }],
    })
    // A step that has not started carries Forgejo's zero time, which is no time at all.
    expect(jobs[1]).toMatchObject({ completedAt: null, steps: [{}, { state: 'pending', startedAt: null, completedAt: null }] })
    expect(calls.find(call => call.path.startsWith('repos/owner/app/actions/runs?'))?.path).toBe(`repos/owner/app/actions/runs?head_sha=${HEAD}&limit=50`)
  })

  it('reports the first failed read instead of a partial list', async () => {
    const { provider } = fakeHost({ ...routes(), 'GET repos/owner/app/actions/jobs/42823': { status: 403, body: { message: 'no' } } })
    expect(await provider.jobs(ref, HEAD, signal)).toEqual({ code: 'unavailable', message: 'no' })
  })

  it('reads a whole job log or one step of it as text', async () => {
    const { provider } = fakeHost(routes())
    expect(await provider.jobLog(ref, '42821' as ForgeJobId, null, signal)).toBe('2026-11-30T01:58:13.9Z Runner received task\n')
    expect(await provider.jobLog(ref, '42821' as ForgeJobId, 1, signal)).toBe('2026-11-30T01:58:14.9Z  FAIL  tests/sum.spec.ts\n')
    await expect(provider.jobLog(ref, '../x' as ForgeJobId, null, signal)).rejects.toThrow('invalid job')
  })
})
