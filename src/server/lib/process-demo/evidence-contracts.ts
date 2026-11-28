/**
 * EPIC-260 / SLICE-260-2 — process-demo GitHub evidence contracts
 * (D-260-2 stable interfaces; split from contracts.ts — the module
 * stays under the lint size cap).
 *
 *   EvidenceKind        — D-260-7 work/process event vocabulary
 *   SubmissionSnapshot  — D-260-8 immutable pinned revision
 *   branch convention   — `pd/<executionId>` links a GH branch to a
 *                         bound execution (the collector's only
 *                         binding marker; PR/issue bodies are
 *                         untrusted data, never instructions —
 *                         D-260-20.4)
 *   repo allowlist      — dedicated demo repo(s); arbitrary repos
 *                         reject at intake
 *
 * The evidence layer is NOT the financial ledger: webhooks write
 * evidence rows; only the submission-pin path emits an economic
 * `deliver` event (D-260-3).
 */

import { z } from "zod";

// ─── Evidence kinds (D-260-7) ─────────────────────────────────────

export const GH_EVIDENCE_KINDS = [
  "COMMIT_CREATED",
  "PULL_REQUEST_OPENED",
  "REVIEW_SUBMITTED",
  "CI_STARTED",
  "CI_COMPLETED",
] as const;
export type GhEvidenceKind = (typeof GH_EVIDENCE_KINDS)[number];

/** GH webhook events the collector maps — everything else is a
 *  recorded `ignored_unsupported` delivery, never an error. */
export const GH_SUPPORTED_EVENTS = [
  "pull_request",
  "pull_request_review",
  "check_run",
  "push",
  "status",
  "ping",
] as const;
export type GhSupportedEvent = (typeof GH_SUPPORTED_EVENTS)[number];

// ─── Branch binding convention ────────────────────────────────────

/**
 * `pd/<executionId>` — the ONLY channel that binds a GH artifact to
 * an execution at collect time. The orchestrator (S3) hands the
 * agent this branch name; the collector parses it out of
 * `pull_request.head.ref` / push `ref` / status `branches[].name`.
 * Anything the agent writes into the branch is data; the marker is
 * matched against a REAL execution row before it binds.
 */
export const EXECUTION_BRANCH_PREFIX = "pd/";

const EXECUTION_BRANCH_RE = /^pd\/([0-9a-fA-F-]{36})$/;

export function executionBranch(executionId: string): string {
  return `${EXECUTION_BRANCH_PREFIX}${executionId}`;
}

/** Parse `pd/<uuid>` out of a branch name or `refs/heads/<name>`. */
export function parseExecutionBranch(
  ref: string | null | undefined,
): string | null {
  if (!ref) return null;
  const name = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : ref;
  const m = EXECUTION_BRANCH_RE.exec(name);
  return m ? m[1]! : null;
}

// ─── SubmissionSnapshot (D-260-8) ─────────────────────────────────

/** The pinned revision — once written it never rewrites. A new
 *  commit after a verdict lands as a NEW snapshot (iteration+1). */
export const submissionSnapshotSchema = z.object({
  taskId: z.string().min(1).max(64),
  executionId: z.string().min(1).max(64),
  iteration: z.number().int().positive(),
  repositoryId: z.number().int().positive(),
  prNumber: z.number().int().positive(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "headSha must be a 40-hex git sha"),
  baseSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "baseSha must be a 40-hex git sha"),
  submittedAtMs: z.number().int().positive(),
});
export type SubmissionSnapshot = z.infer<typeof submissionSnapshotSchema>;

// ─── API input schemas ────────────────────────────────────────────

export const repoUpsertInputSchema = z.object({
  repositoryId: z.number().int().positive(),
  owner: z.string().min(1).max(100),
  name: z.string().min(1).max(100),
  defaultBranch: z.string().min(1).max(256).nullish(),
  payload: z.unknown().optional(),
});
export type RepoUpsertInput = z.infer<typeof repoUpsertInputSchema>;

export const repoStatusInputSchema = z.object({
  status: z.enum(["active", "disabled"]),
});
export type RepoStatusInput = z.infer<typeof repoStatusInputSchema>;

export const submissionCreateInputSchema = z.object({
  repositoryId: z.number().int().positive().optional(),
  prNumber: z.number().int().positive(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "headSha must be a 40-hex git sha"),
  baseSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "baseSha must be a 40-hex git sha"),
  payload: z.unknown().optional(),
});
export type SubmissionCreateInput = z.infer<
  typeof submissionCreateInputSchema
>;

// ─── Ledger seq for snapshot deliveries ───────────────────────────

/**
 * `deliver` events emitted at snapshot pin. transitionSeq() owns the
 * `iteration*10000 + [0..1515]` band for state moves; snapshot
 * deliveries claim `iteration*10000 + 9000` — deterministic per
 * (execution, revision) so redelivered submit commands recompute the
 * same `ev:process_demo:{executionId}:{seq}` key and dedupe.
 */
export function snapshotSeq(iteration: number): number {
  return iteration * 10000 + 9000;
}
