/** Types the dev-console fork adds to the forge registry; upstream's registry ignores the members that use them. */

import type { CheckState, ForgeCommentAuthor, ForgeCommentId } from '@deepseek-ai/dsh-experimental-forge'

/** Opaque host identity of one CI job, stable across reruns of the job. */
export type ForgeJobId = string & { readonly __forgeJobId: unique symbol }

/** One step of a CI job. */
export interface ForgeJobStep {
  readonly number: number
  readonly name: string
  readonly state: CheckState
  readonly startedAt: string | null
  readonly completedAt: string | null
}

/** One CI job the host ran on a commit, with its steps. */
export interface ForgeJob {
  readonly id: ForgeJobId
  readonly runId: string
  readonly name: string
  readonly workflow: string | null
  readonly event: string | null
  readonly state: CheckState
  readonly url: string | null
  readonly attempt: number
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly steps: readonly ForgeJobStep[]
}

/** One comment of a change request's conversation, outside any review thread. */
export interface ForgeConversationComment {
  readonly id: ForgeCommentId
  readonly author: ForgeCommentAuthor | null
  readonly body: string
  readonly createdAt: string
  readonly url: string | null
}

/** Intervals a provider sets for its own change requests. */
export interface ForgePollIntervals {
  readonly checksIntervalMs?: number
  readonly idleIntervalMs?: number
}
