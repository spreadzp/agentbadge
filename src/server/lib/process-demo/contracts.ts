/**
 * EPIC-260 / SLICE-260-1 — Process Demo domain contracts (D-260-2:
 * stable interfaces that EPIC-261 extends only backwards-compatibly).
 *
 *   AgentIdentity   — who the participant is (D-260-9 identity bundle)
 *   TaskAssignment  — operator-authorized task↔agent+role decision
 *   ExecutionBinding— pre-start binding of execution to identity+wallet
 *                     (D-260-6; submissions reference execution_id)
 *   ExecutionState  — state machine incl. typed failure states
 *                     (D-260-13; never collapse into one FAILED)
 *
 * GitHub identity is DATA on the identity bundle, never a substitute
 * for the AgentBadge identity (D-260-9 landmine). Payout recipient is
 * immutable once bound (D-260-11/20.2) — change goes through the
 * audited rebind path only; these schemas carry no update shape for it.
 */

import { z } from "zod";

// ─── Roles ────────────────────────────────────────────────────────

export const DEMO_ROLES = ["coder", "reviewer", "verifier"] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];
export const demoRoleSchema = z.enum(DEMO_ROLES);

// ─── Field primitives ─────────────────────────────────────────────

/** eip155:<chainId>:<registryAddress>:<tokenId> — platform agent ref. */
export const agentIdSchema = z
  .string()
  .regex(
    /^eip155:\d+:0x[0-9a-fA-F]{40}:\d+$/,
    "agentId must be eip155:<chainId>:<registryAddress>:<tokenId>",
  );

/** EVM address (checksummed or lowercase — normalized by the service). */
export const evmWalletSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x EVM address");

// ─── AgentIdentity (D-260-9) ──────────────────────────────────────

/**
 * The participant identity bundle. `agentId` links to the platform
 * AgentRegistration (ERC-8004); `githubIdentity` is the declared GH
 * account used by the provider runtime — provenance links, never
 * substitutes (D-260-9).
 */
export const agentIdentitySchema = z.object({
  agentId: agentIdSchema,
  provider: z.string().min(1).max(64),
  runtime: z.string().min(1).max(128).nullish(),
  githubIdentity: z.string().min(1).max(64),
  payoutWallet: evmWalletSchema,
  capabilities: z.array(z.string().min(1).max(64)).max(32).nullish(),
});
export type AgentIdentity = z.infer<typeof agentIdentitySchema>;

export const DEMO_AGENT_STATUSES = [
  "active",
  "suspended",
  "revoked",
] as const;
export type DemoAgentStatus = (typeof DEMO_AGENT_STATUSES)[number];

// ─── TaskAssignment (D-260-20.1) ──────────────────────────────────

/** Operator-authorized assignment decision — the record that spawns
 *  an ExecutionBinding. */
export const taskAssignmentSchema = z.object({
  taskId: z.string().min(1).max(64),
  agentId: agentIdSchema,
  role: demoRoleSchema,
  /** operator principal id — the authorizing actor. */
  assignedBy: z.string().min(1).max(128),
  assignedAtMs: z.number().int().positive(),
});
export type TaskAssignment = z.infer<typeof taskAssignmentSchema>;

export const ASSIGNMENT_STATUSES = [
  "ACTIVE",
  "SUPERSEDED",
  "CANCELLED",
] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

// ─── ExecutionBinding (D-260-6) ───────────────────────────────────

/**
 * Fixed BEFORE execution starts: the accountability chain
 * identity→assignment→execution→(GH actor→SHA→verification→
 * settlement lands in later slices). Everything here is a snapshot —
 * the agent profile may change, the binding never rewrites.
 * `assignedWallet` is the payout recipient.
 */
export const executionBindingSchema = z.object({
  executionId: z.string().min(1).max(64),
  taskId: z.string().min(1).max(64),
  assignmentId: z.string().min(1).max(64),
  agentId: agentIdSchema,
  role: demoRoleSchema,
  provider: z.string().min(1).max(64),
  runtime: z.string().min(1).max(128).nullish(),
  githubIdentity: z.string().min(1).max(64),
  assignedWallet: evmWalletSchema,
  createdAtMs: z.number().int().positive(),
});
export type ExecutionBinding = z.infer<typeof executionBindingSchema>;

// ─── Execution state machine (D-260-13) ───────────────────────────

export const EXECUTION_STATES = [
  // happy path
  "ASSIGNED",
  "RUNNING",
  "SUBMITTED",
  "REVIEW",
  "ACCEPTED",
  // non-terminal holds / terminals
  "HOLD",
  "HOLD_FOR_OPERATOR",
  "REJECTED",
  "CANCELLED",
  // typed failure/timeout terminals — never collapse into one FAILED
  "AGENT_NOT_STARTED",
  "AGENT_STALLED",
  "SUBMISSION_MISSING",
  "CI_STALLED",
  "REVIEW_INCOMPLETE",
  "VERIFIER_UNAVAILABLE",
] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];

export const TERMINAL_EXECUTION_STATES: ReadonlySet<ExecutionState> =
  new Set([
    "ACCEPTED",
    "REJECTED",
    "CANCELLED",
    "AGENT_NOT_STARTED",
    "AGENT_STALLED",
    "SUBMISSION_MISSING",
    "CI_STALLED",
    "REVIEW_INCOMPLETE",
    "VERIFIER_UNAVAILABLE",
  ]);

/** States from which the payout recipient may still be re-bound
 *  WITHOUT the state-machinery ceremony — but still only through the
 *  audited rebind path (there is no other writer of assignedWallet). */
export const PRE_START_STATES: ReadonlySet<ExecutionState> = new Set([
  "ASSIGNED",
]);

/**
 * Legal transitions. Assignment/acceptance/rework own the driving
 * events (S3/S4/S5) — this map is the legality authority now.
 *
 *   ASSIGNED  → RUNNING | AGENT_NOT_STARTED | CANCELLED
 *   RUNNING   → SUBMITTED | AGENT_STALLED | SUBMISSION_MISSING |
 *               CANCELLED | HOLD
 *   SUBMITTED → REVIEW | HOLD | CANCELLED
 *   REVIEW    → ACCEPTED | REJECTED | REVIEW_INCOMPLETE | CI_STALLED |
 *               VERIFIER_UNAVAILABLE | HOLD | CANCELLED | RUNNING
 *               (rework after CHANGES_REQUESTED — S3; new iteration,
 *               never a new payout)
 *   HOLD      → RUNNING | REVIEW | CANCELLED   (resume to a work state)
 *   HOLD_FOR_OPERATOR → HOLD | CANCELLED       (operator resolves; S5)
 *   terminals → (none)
 */
export const EXECUTION_TRANSITIONS: Readonly<
  Record<ExecutionState, readonly ExecutionState[]>
> = {
  ASSIGNED: ["RUNNING", "AGENT_NOT_STARTED", "CANCELLED"],
  RUNNING: [
    "SUBMITTED",
    "AGENT_STALLED",
    "SUBMISSION_MISSING",
    "CANCELLED",
    "HOLD",
  ],
  SUBMITTED: ["REVIEW", "HOLD", "CANCELLED"],
  REVIEW: [
    "ACCEPTED",
    "REJECTED",
    "REVIEW_INCOMPLETE",
    "CI_STALLED",
    "VERIFIER_UNAVAILABLE",
    "HOLD",
    "CANCELLED",
    "RUNNING",
  ],
  ACCEPTED: [],
  HOLD: ["RUNNING", "REVIEW", "CANCELLED"],
  HOLD_FOR_OPERATOR: ["HOLD", "CANCELLED"],
  REJECTED: [],
  CANCELLED: [],
  AGENT_NOT_STARTED: [],
  AGENT_STALLED: [],
  SUBMISSION_MISSING: [],
  CI_STALLED: [],
  REVIEW_INCOMPLETE: [],
  VERIFIER_UNAVAILABLE: [],
};

export const canTransition = (from: ExecutionState, to: ExecutionState) =>
  EXECUTION_TRANSITIONS[from].includes(to);

// ─── Ledger emission (canonical replay — D-260-7) ─────────────────

/** econ-ledger `source` for every process-demo event. Distinct stream
 *  per execution: `sourceId = executionId` so replays rebuild a
 *  task-scoped timeline by grouping on payload.taskId. */
export const PROCESS_DEMO_SOURCE = "process_demo" as const;

/**
 * Deterministic seq per (iteration, from, to): replays and event
 * redeliveries recompute the SAME seq → idempotent dedupe
 * (`ev:{source}:{sourceId}:{seq}`). Ordinals follow the canonical
 * state order below. Known residual edge: the exact same
 * (iteration, from, to) transition twice inside one execution
 * collapses into one event — documented, accepted for v1.
 */
const STATE_ORD: Readonly<Record<ExecutionState, number>> = {
  ASSIGNED: 1,
  RUNNING: 2,
  SUBMITTED: 3,
  REVIEW: 4,
  ACCEPTED: 5,
  REJECTED: 6,
  HOLD: 7,
  HOLD_FOR_OPERATOR: 8,
  CANCELLED: 9,
  AGENT_NOT_STARTED: 10,
  AGENT_STALLED: 11,
  SUBMISSION_MISSING: 12,
  CI_STALLED: 13,
  REVIEW_INCOMPLETE: 14,
  VERIFIER_UNAVAILABLE: 15,
};

/** seq for the task_assigned creation event (iteration 1, no from). */
export const TASK_ASSIGNED_SEQ = 10000 + 0 * 100 + STATE_ORD.ASSIGNED;

export function transitionSeq(
  iteration: number,
  from: ExecutionState,
  to: ExecutionState,
): number {
  return iteration * 10000 + STATE_ORD[from] * 100 + STATE_ORD[to];
}

// ─── API input schemas ────────────────────────────────────────────

export const demoAgentRegisterInputSchema = agentIdentitySchema.extend({
  payload: z.unknown().optional(),
});
export type DemoAgentRegisterInput = z.infer<
  typeof demoAgentRegisterInputSchema
>;

export const demoTaskCreateInputSchema = z.object({
  projectId: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  spec: z
    .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.null()])
    .optional(),
  payload: z.unknown().optional(),
});
export type DemoTaskCreateInput = z.infer<typeof demoTaskCreateInputSchema>;

export const assignmentCreateInputSchema = z.object({
  taskId: z.string().min(1).max(64),
  agentId: agentIdSchema,
  role: demoRoleSchema,
  idempotencyKey: z.string().min(8).max(128).nullish(),
  payload: z.unknown().optional(),
});
export type AssignmentCreateInput = z.infer<
  typeof assignmentCreateInputSchema
>;

export const executionTransitionInputSchema = z.object({
  to: z.enum(EXECUTION_STATES),
  reason: z.string().max(500).nullish(),
  atMs: z.number().int().positive().optional(),
});
export type ExecutionTransitionInput = z.infer<
  typeof executionTransitionInputSchema
>;

export const recipientRebindInputSchema = z.object({
  newWallet: evmWalletSchema,
  reason: z.string().min(1).max(500),
});
export type RecipientRebindInput = z.infer<
  typeof recipientRebindInputSchema
>;
