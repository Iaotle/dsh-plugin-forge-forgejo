/** Reads the Actions jobs of a commit and their logs through Forgejo's Actions API. */

import type {
  ChangeRequestRef,
  CheckState,
  ForgeFailure,
} from '@deepseek-ai/dsh-experimental-forge'
import type { ForgeJob, ForgeJobId, ForgeJobStep } from './fork-types.ts'
import { z } from 'zod'
import type { ForgejoApi } from './api.ts'
import { pool } from './pool.ts'
import type { JobNode, RunNode } from './schemas.ts'
import { jobSchema, runsSchema } from './schemas.ts'
import { absoluteUrl, repositoryPath } from './urls.ts'

/** Runs of one commit a job listing reads; Forgejo starts one run per workflow and triggering event. */
const RUNS = 50

/** A job or step status as a check state; `waiting`, `running`, `blocked` and unknown states read as pending. */
export function jobState(status: string): CheckState {
  switch (status) {
    case 'success': return 'success'
    case 'failure': return 'failure'
    case 'cancelled': return 'cancelled'
    case 'skipped': return 'skipped'
    default: return 'pending'
  }
}

/** A step or job time, or null for Forgejo's zero time, which it reports for a step that has not started. */
function timeOf(value: string | null | undefined): string | null {
  return value === null || value === undefined || value === '' || value.startsWith('0001-') ? null : value
}

/**
 * Map a job read and its run to a job.
 * @param host - Forgejo host, for relative URLs.
 * @param job - the job as a job read reports it, with its steps.
 * @param run - the run the job belongs to.
 * @returns the job; its start is its first step's, its end its last step's once the job is done.
 */
export function jobOf(host: string, job: JobNode, run: RunNode): ForgeJob {
  const steps = (job.steps ?? []).map((step): ForgeJobStep => ({
    number: step.number, name: step.name, state: jobState(step.status), startedAt: timeOf(step.started), completedAt: timeOf(step.stopped),
  }))
  const state = jobState(job.status)
  return {
    id: String(job.id) as ForgeJobId,
    runId: String(run.id),
    name: job.name,
    workflow: run.workflow_id ?? null,
    event: run.event ?? null,
    state,
    url: absoluteUrl(host, job.html_url),
    attempt: job.attempt ?? 1,
    startedAt: steps.find(step => step.startedAt !== null)?.startedAt ?? null,
    completedAt: state === 'pending' ? null : steps.findLast(step => step.completedAt !== null)?.completedAt ?? null,
    steps,
  }
}

/**
 * List the Actions jobs of a commit with their steps: the commit's runs, each run's jobs, then each job for its steps.
 * @param api - Forgejo REST client.
 * @param ref - change request whose repository ran the jobs.
 * @param headSha - full object name of the commit.
 * @param concurrency - most job reads at once.
 * @param signal - cancels the reads.
 * @returns the jobs, oldest run first and in each run's order, or the first failed read.
 */
export async function readJobs(
  api: ForgejoApi, ref: ChangeRequestRef, headSha: string, concurrency: number, signal: AbortSignal,
): Promise<readonly ForgeJob[] | ForgeFailure> {
  const { host } = ref.repository
  const base = repositoryPath(ref)
  const runsRead = await api.get(host, `${base}/actions/runs?head_sha=${headSha}&limit=${RUNS}`, signal)
  if (!runsRead.ok) return runsRead.failure
  const runs = runsSchema.safeParse(runsRead.body)
  if (!runs.success) return { code: 'unavailable', message: 'unexpected Forgejo answer to the run read' }
  const ordered = [...runs.data.workflow_runs].sort((left, right) => left.id - right.id)
  const listed: { run: RunNode; ids: number[] }[] = []
  let failure: ForgeFailure | undefined
  await pool(ordered, concurrency, async (run) => {
    const read = await api.get(host, `${base}/actions/runs/${run.id}/jobs`, signal)
    const jobs = read.ok ? z.array(z.object({ id: z.number() })).safeParse(read.body) : undefined
    if (!read.ok) failure ??= read.failure
    else if (jobs?.success !== true) failure ??= { code: 'unavailable', message: 'unexpected Forgejo answer to the job listing' }
    else listed.push({ run, ids: jobs.data.map(job => job.id) })
  })
  if (failure !== undefined) return failure
  const wanted = listed.sort((left, right) => left.run.id - right.run.id).flatMap(({ run, ids }) => ids.map(id => ({ run, id })))
  const jobs = new Array<ForgeJob>(wanted.length)
  await pool(wanted.map((entry, index) => ({ ...entry, index })), concurrency, async ({ run, id, index }) => {
    const read = await api.get(host, `${base}/actions/jobs/${id}`, signal)
    const job = read.ok ? jobSchema.safeParse(read.body) : undefined
    if (!read.ok) failure ??= read.failure
    else if (job?.success !== true) failure ??= { code: 'unavailable', message: 'unexpected Forgejo answer to the job read' }
    else jobs[index] = jobOf(host, job.data, run)
  })
  return failure ?? jobs
}

/**
 * Read the log of a job's latest attempt as plain text.
 * @param api - Forgejo REST client.
 * @param ref - change request whose repository ran the job.
 * @param job - the job.
 * @param step - one step's number, or null for the whole log.
 * @param signal - cancels the read.
 * @returns the text, or why Forgejo did not serve it; a job that has not started answers `not-found`.
 */
export async function readJobLog(
  api: ForgejoApi, ref: ChangeRequestRef, job: ForgeJobId, step: number | null, signal: AbortSignal,
): Promise<string | ForgeFailure> {
  if (!/^\d+$/.test(job)) throw new Error(`forge-forgejo: invalid job ${JSON.stringify(job)}`)
  if (step !== null && (!Number.isSafeInteger(step) || step < 0)) throw new Error(`forge-forgejo: invalid step ${String(step)}`)
  const query = step === null ? '' : `?step=${step}`
  const read = await api.request(ref.repository.host, `${repositoryPath(ref)}/actions/jobs/${job}/logs${query}`, signal, { text: true })
  return read.ok ? String(read.body ?? '') : read.failure
}
