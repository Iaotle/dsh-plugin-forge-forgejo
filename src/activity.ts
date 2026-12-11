/**
 * Activity of a Forgejo pull request, read from the issue timeline `issues/<number>/timeline`: the comments, submitted
 * reviews, pushes, and changes of state in the order they happened.
 */

import type {
  ChangeRequestActivityItem, ChangeRequestRef, ForgeCommentAuthor, ForgeFailure, ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import { PAGE_SIZE } from './api.ts'
import type { ForgejoApi } from './api.ts'
import { timelineEntrySchema } from './schemas.ts'
import type { ReviewNode, TimelineEntry, UserNode } from './schemas.ts'
import { absoluteUrl, repositoryPath } from './urls.ts'

/** The latest entries of a pull request's timeline. */
export interface Timeline {
  /** Entries oldest first. */
  readonly entries: readonly TimelineEntry[]
  /** Whether the pull request has entries older than `entries` holds. */
  readonly truncated: boolean
}

/** Who turned a pull request's automatic merge on, as the timeline records it. */
export interface ScheduledMerge {
  /** Login of the account that scheduled the merge. */
  readonly enabledBy: string | null
}

/** What `activityItems` reads besides the timeline. */
export interface ActivityParts {
  readonly host: string
  /** Full name of the pull request's repository, `owner/name`. */
  readonly repository: string
  /** Submitted reviews by id, which hold the decision and comment count the timeline entry lacks. */
  readonly reviews: ReadonlyMap<number, ReviewNode>
  /** First line of each commit message of the pull request by commit id. */
  readonly commitTitles: ReadonlyMap<string, string>
  /** Commit ids of the pull request, oldest first. */
  readonly commits: readonly string[]
  /** Account that opened the pull request, to whom the commits of its first push are attributed. */
  readonly author: UserNode | null
  /** ISO 8601 time the pull request was opened. */
  readonly openedAt: string
  /** Whether the timeline holds every entry, so the commits no push entry names belong to the opening. */
  readonly complete: boolean
}

const pushSchema = z.object({ is_force_push: z.boolean().nullish(), commit_ids: z.array(z.string()).nullish() })

/** The `WIP:` and `[WIP]` prefixes Forgejo reads a draft from. */
const DRAFT_PREFIX = /^(?:\s*(?:\[WIP\]|WIP:)\s*)+/i

/**
 * Read the latest `max` entries of a pull request's timeline. Forgejo lists the timeline oldest first, so the latest
 * entries are the last pages: one read finds the host's total, and the pages that hold the latest entries follow.
 * A host that reports no total is read from the start, which yields its oldest entries.
 * @param api - Forgejo reads.
 * @param ref - pull request.
 * @param max - most entries to return.
 * @param signal - cancels the reads.
 * @returns the entries, or the failure of a read.
 */
export async function loadTimeline(
  api: ForgejoApi, ref: ChangeRequestRef, max: number, signal: AbortSignal,
): Promise<Timeline | ForgeFailure> {
  const { host } = ref.repository
  const path = `${repositoryPath(ref)}/issues/${ref.number}/timeline`
  const schema = z.array(timelineEntrySchema)
  const unexpected: ForgeFailure = { code: 'unavailable', message: 'unexpected Forgejo answer to the timeline read' }
  const first = await api.get(host, `${path}?limit=${PAGE_SIZE}&page=1`, signal)
  if (!first.ok) return first.failure
  const head = schema.safeParse(first.body)
  if (!head.success) return unexpected
  const size = head.data.length
  const { total } = first
  if (total === null && size >= PAGE_SIZE) {
    const read = await api.list(host, path, max, signal)
    if ('ok' in read) return read.failure
    const parsed = schema.safeParse(read.items)
    return parsed.success ? { entries: parsed.data, truncated: read.truncated } : unexpected
  }
  if (total === null || total <= size || size === 0) return { entries: head.data.slice(-max), truncated: head.data.length > max }
  const pages = Math.ceil(total / size)
  const firstPage = Math.floor(Math.max(0, total - max) / size) + 1
  const entries: TimelineEntry[] = firstPage === 1 ? [...head.data] : []
  for (let page = Math.max(2, firstPage); page <= pages; page += 1) {
    const read = await api.get(host, `${path}?limit=${PAGE_SIZE}&page=${page}`, signal)
    if (!read.ok) return read.failure
    const parsed = schema.safeParse(read.body)
    if (!parsed.success) return unexpected
    entries.push(...parsed.data)
  }
  return { entries: entries.slice(-max), truncated: total > max }
}

/**
 * The automatic merge a pull request has scheduled: the latest of the entries that schedule and cancel it.
 * @param entries - timeline entries, oldest first.
 * @returns who scheduled it, or null while none is scheduled.
 */
export function scheduledMergeOf(entries: readonly TimelineEntry[]): ScheduledMerge | null {
  const last = entries.findLast(entry => entry.type === 'pull_scheduled_merge' || entry.type === 'pull_cancel_scheduled_merge')
  return last?.type === 'pull_scheduled_merge' ? { enabledBy: last.user?.login ?? null } : null
}

function actorOf(host: string, user: UserNode | null | undefined): ForgeCommentAuthor | null {
  return user == null ? null : { login: user.login, avatarUrl: absoluteUrl(host, user.avatar_url), bot: user.type === 'bot' }
}

function verdictOf(review: ReviewNode | undefined): ReviewVerdict {
  if (review?.dismissed === true) return 'dismissed'
  if (review?.state === 'APPROVED') return 'approved'
  return review?.state === 'REQUEST_CHANGES' ? 'changes-requested' : 'commented'
}

/** A change of title as the draft marker it toggles, or a rename. */
function titleItem(entry: TimelineEntry, at: ChangeRequestActivityItem['at'], actor: ForgeCommentAuthor | null): ChangeRequestActivityItem {
  const from = entry.old_title ?? ''
  const to = entry.new_title ?? ''
  const draftBefore = DRAFT_PREFIX.test(from)
  const draftAfter = DRAFT_PREFIX.test(to)
  if (draftBefore !== draftAfter && from.replace(DRAFT_PREFIX, '') === to.replace(DRAFT_PREFIX, '')) {
    return { kind: draftAfter ? 'converted-to-draft' : 'ready-for-review', at, actor }
  }
  return { kind: 'renamed', at, actor, from, to }
}

/** The entry's own text for a record with no kind of its own, or undefined for an entry that is not shown. */
function otherText(entry: TimelineEntry, repository: string): string | undefined {
  switch (entry.type) {
    case 'label': return `${entry.body === '1' ? 'added' : 'removed'} the label ${entry.label?.name ?? ''}`.trim()
    case 'assignees': {
      const login = entry.assignee?.login
      return login === undefined ? undefined : `${entry.removed_assignee === true ? 'unassigned' : 'assigned'} ${login}`
    }
    case 'change_target_branch': return `changed the base branch from ${entry.old_ref ?? ''} to ${entry.new_ref ?? ''}`
    case 'delete_branch': return entry.old_ref == null || entry.old_ref === '' ? 'deleted the head branch' : `deleted the branch ${entry.old_ref}`
    case 'lock': return 'locked the conversation'
    case 'unlock': return 'unlocked the conversation'
    case 'dismiss_review': return 'dismissed a review'
    case 'issue_ref':
    case 'pull_ref':
    case 'comment_ref': {
      const issue = entry.ref_issue
      if (issue == null) return undefined
      const other = issue.repository?.full_name
      return `mentioned this in ${other === undefined || other === repository ? '' : other}#${issue.number}`
    }
    default: return undefined
  }
}

/** The JSON an entry's body holds, or undefined for a body that is not JSON. */
function jsonOf(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch (error) {
    void error // A push entry whose body is not JSON names no commits.
    return undefined
  }
}

/**
 * The items of a push. A force push lists the old and new head rather than the commits it brought, so it names none.
 */
function pushItems(entry: TimelineEntry, parts: ActivityParts, actor: ForgeCommentAuthor | null): ChangeRequestActivityItem[] {
  const at = entry.created_at
  const parsed = pushSchema.safeParse(jsonOf(entry.body ?? ''))
  const push = parsed.success ? parsed.data : undefined
  if (push?.is_force_push === true) return [{ kind: 'force-pushed', at, actor }]
  return (push?.commit_ids ?? []).map((sha): ChangeRequestActivityItem => (
    { kind: 'commit', at, actor, sha, title: parts.commitTitles.get(sha) ?? '' }
  ))
}

function entryItems(entry: TimelineEntry, parts: ActivityParts): ChangeRequestActivityItem[] {
  const at = entry.created_at
  const actor = actorOf(parts.host, entry.user)
  switch (entry.type) {
    case 'comment': return [{ kind: 'comment', at, actor, body: entry.body ?? '', url: entry.html_url ?? null }]
    case 'review': {
      const review = entry.review_id == null ? undefined : parts.reviews.get(entry.review_id)
      return [{
        kind: 'review', at, actor, verdict: verdictOf(review), body: entry.body ?? review?.body ?? '', comments: review?.comments_count ?? 0,
        url: review?.html_url ?? entry.html_url ?? null,
      }]
    }
    case 'close': return [{ kind: 'closed', at, actor }]
    case 'reopen': return [{ kind: 'reopened', at, actor }]
    case 'merge_pull': return [{ kind: 'merged', at, actor }]
    case 'change_title': return [titleItem(entry, at, actor)]
    case 'review_request': {
      const reviewer = entry.assignee?.login ?? entry.assignee_team?.name ?? null
      return [entry.removed_assignee === true
        ? { kind: 'other', at, actor, text: `removed the review request for ${reviewer ?? 'a reviewer'}` }
        : { kind: 'review-requested', at, actor, reviewer }]
    }
    case 'pull_scheduled_merge': return [{ kind: 'auto-merge-enabled', at, actor }]
    case 'pull_cancel_scheduled_merge': return [{ kind: 'auto-merge-disabled', at, actor }]
    case 'pull_push': return pushItems(entry, parts, actor)
    default: {
      const text = otherText(entry, parts.repository)
      return text === undefined ? [] : [{ kind: 'other', at, actor, text }]
    }
  }
}

/**
 * Map a timeline to activity items. Forgejo's timeline has no entry for the commits a pull request is opened with, so
 * once the timeline is complete the commits no push names come first, at the time the pull request was opened; after a
 * force push, which names no commits, they follow the latest one at its time.
 * @param entries - timeline entries, oldest first.
 * @param parts - the reads the entries refer to.
 * @returns the items, oldest first.
 */
export function activityItems(entries: readonly TimelineEntry[], parts: ActivityParts): ChangeRequestActivityItem[] {
  const items = entries.flatMap(entry => entryItems(entry, parts))
  if (!parts.complete) return items
  const pushed = new Set(items.flatMap(item => item.kind === 'commit' ? [item.sha] : []))
  const actor = actorOf(parts.host, parts.author)
  const forced = items.findLastIndex(item => item.kind === 'force-pushed')
  const forcedAt = items[forced]?.at ?? parts.openedAt
  const unnamed = parts.commits.filter(sha => !pushed.has(sha))
    .map((sha): ChangeRequestActivityItem => ({ kind: 'commit', at: forcedAt, actor, sha, title: parts.commitTitles.get(sha) ?? '' }))
  return forced === -1 ? [...unnamed, ...items] : [...items.slice(0, forced + 1), ...unnamed, ...items.slice(forced + 1)]
}
