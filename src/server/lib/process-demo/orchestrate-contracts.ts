/**
 * EPIC-260 / SLICE-260-3 — orchestration contracts: provider adapter
 * types, task-spec shape, timeout policy, route input schemas.
 *
 * Trust boundaries (D-260-20.4/5):
 * - the task spec delivered to a provider is DATA — instructions for
 *   the agent, never interpreted platform-side;
 * - the session row is the provider's CLAIM of work; collector
 *   evidence is the fact. The sweep compares the two;
 * - allowedActions is the demo's action scope (read task, work in
 *   the pd/<execId> branch, commit, open PR) — enforced by what the
 *   collector binds, not by trusting the provider.
 */

import { z } from "zod";

// ─── Task spec → provider ─────────────────────────────────────────

/** The ONLY actions the demo permits an external agent — anything
 *  else (org settings, repo admin, other branches) is out of scope
 *  by construction: the collector only binds `pd/*` branches. */
export const ALLOWED_AGENT_ACTIONS = [
  "read_task",
  "branch_work",
  "commit",
  "open_pr",
] as const;
export type AllowedAgentAction = (typeof ALLOWED_AGENT_ACTIONS)[number];

export const taskSpecSchema = z.object({
  executionId: z.string().min(1),
  taskId: z.string().min(1),
  role: z.string().min(1),
  repositoryFullName: z.string().min(1),
  repositoryId: z.number().int().positive(),
  /** `pd/<executionId>` — the only branch the collector binds. */
  branch: z.string().min(1),
  /** Task instructions — opaque upstream data (D-260-20.4). */
  instructions: z.unknown().optional(),
  budget: z
    .object({ amount: z.string(), currency: z.literal("USDC") })
    .optional(),
  allowedActions: z.array(z.enum(ALLOWED_AGENT_ACTIONS)),
  /** rework only — prior pinned submission for context. */
  reworkContext: z
    .object({
      iteration: z.number().int().positive(),
      priorPrNumber: z.number().int().positive().optional(),
      priorHeadSha: z.string().optional(),
    })
    .optional(),
});
export type TaskSpec = z.infer<typeof taskSpecSchema>;

// ─── Provider adapter ─────────────────────────────────────────────

/** Provider-reported phase — a CLAIM, never evidence (D-260-20.4). */
export type SessionPhase =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface SessionStart {
  sessionRef: string;
  status: SessionPhase;
}

export interface SessionPoll {
  status: SessionPhase;
  /** provider-reported PR link — verified against collector
   *  evidence before it means anything (agent-reported ≠ fact). */
  prNumber?: number;
  headSha?: string;
}

export interface ProviderAdapter {
  readonly name: string;
  /** Deliver the task spec and start a session. Throws on
   *  transport/config failure — the caller decides the failure
   *  state (launch start-fail → AGENT_NOT_STARTED). */
  start(spec: TaskSpec): Promise<SessionStart>;
  /** Refresh a session's provider-reported phase. */
  poll(sessionRef: string): Promise<SessionPoll>;
  /** Best-effort cancel — errors are swallowed by the caller. */
  cancel(sessionRef: string): Promise<void>;
}

// ─── Timeout policy (sweep deadlines, ms after stateEnteredAtMs) ──

export interface OrchestrationTimeouts {
  /** ASSIGNED → AGENT_NOT_STARTED: launch not invoked in time. */
  launchMs: number;
  /** RUNNING + session still starting/running → AGENT_STALLED. */
  workMs: number;
  /** RUNNING + provider claims completed but collector saw no bound
   *  artifact (PR for coder, REVIEW_SUBMITTED for reviewer) →
   *  SUBMISSION_MISSING. Grace after provider completion. */
  submissionGraceMs: number;
  /** REVIEW + bound CI_STARTED without CI_COMPLETED → CI_STALLED. */
  ciMs: number;
  /** REVIEW without verdict → REVIEW_INCOMPLETE. */
  reviewMs: number;
}

export const DEFAULT_TIMEOUTS: OrchestrationTimeouts = {
  launchMs: 5 * 60_000,
  workMs: 45 * 60_000,
  submissionGraceMs: 10 * 60_000,
  ciMs: 20 * 60_000,
  reviewMs: 60 * 60_000,
};

// ─── Route inputs ─────────────────────────────────────────────────

export const launchExecutionInputSchema = z.object({
  /** optional spec overrides — repositoryId/branch come from the
   *  task+execution, not free input. */
  budget: z
    .object({ amount: z.string().max(32), currency: z.literal("USDC") })
    .optional(),
  payload: z.unknown().optional(),
});
export type LaunchExecutionInput = z.infer<
  typeof launchExecutionInputSchema
>;

export const reworkExecutionInputSchema = z.object({
  reason: z.string().min(1).max(500),
  payload: z.unknown().optional(),
});
export type ReworkExecutionInput = z.infer<
  typeof reworkExecutionInputSchema
>;

export const sweepInputSchema = z.object({
  /** override deadline policy for this sweep (tests/demo control). */
  timeouts: z
    .object({
      launchMs: z.number().int().positive().optional(),
      workMs: z.number().int().positive().optional(),
      submissionGraceMs: z.number().int().positive().optional(),
      ciMs: z.number().int().positive().optional(),
      reviewMs: z.number().int().positive().optional(),
    })
    .optional(),
});
export type SweepInput = z.infer<typeof sweepInputSchema>;
