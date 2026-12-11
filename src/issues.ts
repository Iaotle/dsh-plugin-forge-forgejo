/** Issues of one Forgejo repository: the list, one issue with its comments, and comment, close, label and create writes. */

import type { ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { actionFailure, ForgejoApi } from './api.ts'
import type { ApiFailure } from './api.ts'
import { userSchema } from './schemas.ts'

/** Most open issues one list reads. */
const MAX_ISSUES = 500

/** Most comments one issue read returns. */
const MAX_COMMENTS = 200

const labelSchema = z.object({ id: z.number(), name: z.string(), color: z.string().nullish() })

const issueNode = z.object({
  number: z.number(),
  html_url: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.string(),
  user: userSchema.nullish(),
  assignees: z.array(userSchema).nullish(),
  labels: z.array(labelSchema).nullish(),
  comments: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  pull_request: z.unknown().nullish(),
})

const commentNode = z.object({ id: z.number(), body: z.string(), user: userSchema.nullish(), created_at: z.string(), html_url: z.string() })

/** A label of an issue or of its repository. */
export interface IssueLabel {
  readonly id: number
  readonly name: string
  /** Hex colour without `#`, when the label has one. */
  readonly color?: string
}

/** An issue as the console lists it. The body is left out: `detail` reads it. */
export interface IssueSummary {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: 'open' | 'closed'
  readonly author: string
  readonly assignees: readonly string[]
  readonly labels: readonly IssueLabel[]
  readonly comments: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** A comment on an issue. */
export interface IssueComment {
  readonly id: number
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly url: string
}

/** One issue read in full. */
export interface IssueDetail extends IssueSummary {
  readonly body: string
  readonly thread: readonly IssueComment[]
  /** Every label the repository defines, so a caller can offer the ones the issue lacks. */
  readonly repositoryLabels: readonly IssueLabel[]
}

/** The repository an issue call addresses. */
export interface IssueRepository {
  readonly host: string
  readonly owner: string
  readonly name: string
}

/** What an issue call returned: the value, or why it failed. A failed write says whether its outcome is known. */
export type IssueResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: ForgeFailure; readonly unknown: boolean }

function failed(result: ApiFailure): { ok: false; failure: ForgeFailure; unknown: boolean } {
  return { ok: false, failure: result.failure, unknown: actionFailure(result).code === 'unknown' }
}

const unexpected = (what: string): { ok: false; failure: ForgeFailure; unknown: boolean } =>
  ({ ok: false, failure: { code: 'unavailable', message: `unexpected Forgejo answer to ${what}` }, unknown: false })

const labelOf = (label: z.infer<typeof labelSchema>): IssueLabel =>
  ({ id: label.id, name: label.name, ...label.color == null ? {} : { color: label.color } })

const summaryOf = (node: z.infer<typeof issueNode>): IssueSummary => ({
  number: node.number,
  url: node.html_url,
  title: node.title,
  state: node.state === 'closed' ? 'closed' : 'open',
  author: node.user?.login ?? '',
  assignees: (node.assignees ?? []).map(user => user.login),
  labels: (node.labels ?? []).map(labelOf),
  comments: node.comments,
  createdAt: node.created_at,
  updatedAt: node.updated_at,
})

/** Reads and writes the issues of Forgejo repositories through the REST API; the tokens come from the API client. */
export class ForgejoIssues {
  /** @param api - Forgejo REST client, which picks the read or write token per request. */
  constructor(private readonly api: ForgejoApi) {}

  private path(repository: IssueRepository, rest = ''): string {
    return `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/${rest}`
  }

  /**
   * List the open issues of a repository, most recently updated first; pull requests are not issues here.
   * @param repository - the repository.
   * @param signal - cancels the read.
   * @returns at most 500 issues.
   */
  async list(repository: IssueRepository, signal: AbortSignal): Promise<IssueResult<IssueSummary[]>> {
    const read = await this.api.list(repository.host, this.path(repository, 'issues?state=open&type=issues&sort=recentupdate'), MAX_ISSUES, signal)
    if ('ok' in read) return failed(read)
    const parsed = z.array(issueNode).safeParse(read.items)
    return parsed.success ? { ok: true, value: parsed.data.filter(node => node.pull_request == null).map(summaryOf) } : unexpected('the issue list')
  }

  /**
   * List the open pull requests of a repository, most recently updated first.
   * @param repository - the repository.
   * @param signal - cancels the read.
   * @returns at most 500 pull requests with their number, title and address.
   */
  async listPulls(
    repository: IssueRepository, signal: AbortSignal,
  ): Promise<IssueResult<{ number: number; title: string; url: string }[]>> {
    const read = await this.api.list(repository.host, this.path(repository, 'pulls?state=open&sort=recentupdate'), MAX_ISSUES, signal)
    if ('ok' in read) return failed(read)
    const parsed = z.array(z.object({ number: z.number(), title: z.string(), html_url: z.string() })).safeParse(read.items)
    if (!parsed.success) return unexpected('the pull request list')
    return { ok: true, value: parsed.data.map(node => ({ number: node.number, title: node.title, url: node.html_url })) }
  }

  /**
   * Read one issue with its body, comments and the repository's labels.
   * @param repository - the repository.
   * @param number - the issue number.
   * @param signal - cancels the reads.
   * @returns the issue.
   */
  async detail(repository: IssueRepository, number: number, signal: AbortSignal): Promise<IssueResult<IssueDetail>> {
    const [issue, comments, labels] = await Promise.all([
      this.api.get(repository.host, this.path(repository, `issues/${String(number)}`), signal),
      this.api.list(repository.host, this.path(repository, `issues/${String(number)}/comments`), MAX_COMMENTS, signal),
      this.api.list(repository.host, this.path(repository, 'labels'), 200, signal),
    ])
    if (!issue.ok) return failed(issue)
    if ('ok' in comments) return failed(comments)
    if ('ok' in labels) return failed(labels)
    const node = issueNode.safeParse(issue.body)
    const parsedComments = z.array(commentNode).safeParse(comments.items)
    const parsedLabels = z.array(labelSchema).safeParse(labels.items)
    if (!node.success || !parsedComments.success || !parsedLabels.success) return unexpected(`issue ${String(number)}`)
    return {
      ok: true,
      value: {
        ...summaryOf(node.data),
        body: node.data.body ?? '',
        thread: parsedComments.data.map(comment => ({
          id: comment.id, author: comment.user?.login ?? '', body: comment.body, createdAt: comment.created_at, url: comment.html_url,
        })),
        repositoryLabels: parsedLabels.data.map(labelOf),
      },
    }
  }

  /**
   * Comment on an issue.
   * @param repository - the repository.
   * @param number - the issue number.
   * @param body - the comment, markdown.
   * @param signal - cancels the write.
   * @returns the new comment's id.
   */
  async comment(repository: IssueRepository, number: number, body: string, signal: AbortSignal): Promise<IssueResult<{ id: number }>> {
    const write = await this.api.request(repository.host, this.path(repository, `issues/${String(number)}/comments`), signal, { method: 'POST', json: { body } })
    if (!write.ok) return failed(write)
    const parsed = z.object({ id: z.number() }).safeParse(write.body)
    return parsed.success ? { ok: true, value: parsed.data } : unexpected('the comment write')
  }

  /**
   * Close an issue.
   * @param repository - the repository.
   * @param number - the issue number.
   * @param signal - cancels the write.
   * @returns nothing on success.
   */
  async close(repository: IssueRepository, number: number, signal: AbortSignal): Promise<IssueResult<null>> {
    const write = await this.api.request(repository.host, this.path(repository, `issues/${String(number)}`), signal, { method: 'PATCH', json: { state: 'closed' } })
    return write.ok ? { ok: true, value: null } : failed(write)
  }

  /**
   * Add and remove labels on an issue, by name.
   * @param repository - the repository.
   * @param number - the issue number.
   * @param change - names to add, which the repository must define, and names to remove.
   * @param signal - cancels the writes.
   * @returns the issue's labels afterwards.
   */
  async relabel(
    repository: IssueRepository, number: number, change: { add?: readonly string[]; remove?: readonly string[] }, signal: AbortSignal,
  ): Promise<IssueResult<IssueLabel[]>> {
    const defined = await this.api.list(repository.host, this.path(repository, 'labels'), 200, signal)
    if ('ok' in defined) return failed(defined)
    const labels = z.array(labelSchema).safeParse(defined.items)
    if (!labels.success) return unexpected('the label list')
    const idOf = (name: string): number | undefined => labels.data.find(label => label.name === name)?.id
    const base = this.path(repository, `issues/${String(number)}/labels`)
    const add = (change.add ?? []).map(name => ({ name, id: idOf(name) }))
    const missing = add.find(entry => entry.id === undefined)
    if (missing !== undefined) return { ok: false, failure: { code: 'not-found', message: `the repository has no label ${missing.name}` }, unknown: false }
    if (add.length > 0) {
      const write = await this.api.request(repository.host, base, signal, { method: 'POST', json: { labels: add.map(entry => entry.id) } })
      if (!write.ok) return failed(write)
    }
    for (const name of change.remove ?? []) {
      const id = idOf(name)
      if (id === undefined) continue
      const write = await this.api.request(repository.host, `${base}/${String(id)}`, signal, { method: 'DELETE' })
      if (!write.ok && write.status !== 404) return failed(write)
    }
    const after = await this.api.get(repository.host, base, signal)
    if (!after.ok) return failed(after)
    const current = z.array(labelSchema).safeParse(after.body)
    return current.success
      ? { ok: true, value: current.data.map(labelOf) }
      : unexpected('the issue labels')
  }

  /**
   * Open an issue.
   * @param repository - the repository.
   * @param input - title, optional markdown body and label names the repository defines.
   * @param signal - cancels the writes.
   * @returns the new issue.
   */
  async create(
    repository: IssueRepository, input: { title: string; body?: string; labels?: readonly string[] }, signal: AbortSignal,
  ): Promise<IssueResult<IssueSummary>> {
    const ids: number[] = []
    if ((input.labels ?? []).length > 0) {
      const defined = await this.api.list(repository.host, this.path(repository, 'labels'), 200, signal)
      if ('ok' in defined) return failed(defined)
      const labels = z.array(labelSchema).safeParse(defined.items)
      if (!labels.success) return unexpected('the label list')
      for (const name of input.labels ?? []) {
        const label = labels.data.find(each => each.name === name)
        if (label === undefined) return { ok: false, failure: { code: 'not-found', message: `the repository has no label ${name}` }, unknown: false }
        ids.push(label.id)
      }
    }
    const write = await this.api.request(repository.host, this.path(repository, 'issues'), signal, {
      method: 'POST', json: { title: input.title, body: input.body ?? '', labels: ids },
    })
    if (!write.ok) return failed(write)
    const node = issueNode.safeParse(write.body)
    return node.success ? { ok: true, value: summaryOf(node.data) } : unexpected('the issue write')
  }
}
