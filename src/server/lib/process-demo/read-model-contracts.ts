/**
 * EPIC-260 / SLICE-260-6 — public read-model contracts (D-260-18,
 * O5). These zod schemas ARE the whitelist: a field reaches
 * `/api/demo/*` only by being declared here. Internal columns never
 * serialize — operator principals (assignedBy/decidedBy/recordedBy/
 * createdBy/classifiedBy), provider session refs, raw payload blobs,
 * registry key material, webhook secrets. Agent-facing ids that ARE
 * public by design: taskId/executionId (resource keys), agentId
 * (AgentBadge identity), githubIdentity, bound payout wallet, chain
 * tx hashes + jobRef/correlationId (D-260-12 viewer correlation),
 * verdict signature+signer (public-verifiable artifacts).
 *
 * Projection-neutral vocabulary (O10): task / execution / evidence /
 * verification / settlement — a future map projection (EPIC-266)
 * reads the same nouns.
 */
import { z } from "zod";

// ─── Shared atoms ────────────────────────────────────────────────

const ms = z.number().int();
const usdc = z.string(); // decimal string — never a float
const sha = z.string();

/** Unified timeline — neutral `kind` vocabulary, `source` shows the
 *  provenance layer without exposing operator principals. */
export const demoTimelineItemSchema = z.object({
  /** ms epoch — the one clock the timeline sorts on. */
  at: ms,
  kind: z.enum([
    "assigned",
    "launched",
    "submitted",
    "evidence",
    "verdict",
    "rework",
    "funded",
    "released",
    "reclaimed",
    "budget_signal",
    "state",
  ]),
  /** Which system produced the fact — never an operator name. */
  source: z.enum(["operator", "agent", "github", "chain", "system"]),
  role: z.string().optional(),
  iteration: z.number().int().optional(),
  detail: z
    .object({
      // evidence
      eventKind: z.string().optional(),
      prNumber: z.number().int().optional(),
      commitSha: sha.optional(),
      actorLogin: z.string().optional(),
      url: z.string().optional(),
      conclusion: z.string().optional(),
      // verdict
      decision: z.string().optional(),
      reasonCodes: z.array(z.string()).optional(),
      // settlement / budget
      txHash: z.string().optional(),
      amount: usdc.optional(),
      signalKind: z.string().optional(),
      usedTokens: z.number().int().optional(),
      budgetTokens: z.number().int().optional(),
      // state
      state: z.string().optional(),
      stateReason: z.string().optional(),
      // submission
      headSha: sha.optional(),
      baseSha: sha.optional(),
      // rework
      reason: z.string().optional(),
    })
    .passthrough()
    .optional(),
});
export type DemoTimelineItem = z.infer<typeof demoTimelineItemSchema>;

// ─── Task view ───────────────────────────────────────────────────

export const demoExecutionViewSchema = z.object({
  executionId: z.string(),
  role: z.string(),
  agentId: z.string(),
  provider: z.string(),
  runtime: z.string().nullable(),
  githubIdentity: z.string(),
  wallet: z.string(), // bound payout wallet snapshot
  state: z.string(), // EXECUTION axis — lifecycle truth
  stateReason: z.string().nullable(),
  iteration: z.number().int(),
  startedAtMs: ms.nullable(),
  submittedAtMs: ms.nullable(),
  closedAtMs: ms.nullable(),
});

export const demoVerificationViewSchema = z.object({
  /** VERIFICATION axis — verdict truth, independent of lifecycle. */
  state: z.enum(["pending", "hold", "accepted", "rejected"]),
  decision: z.string().nullable(),
  reasonCodes: z.array(z.string()),
  factors: z
    .object({
      reviewerVerdict: z.string(),
      ciVerdict: z.string(),
      verifierOutcome: z.string(),
    })
    .nullable(),
  snapshot: z
    .object({
      iteration: z.number().int(),
      prNumber: z.number().int(),
      headSha: sha,
      baseSha: sha,
      submittedAtMs: ms,
    })
    .nullable(),
  decidedAtMs: ms.nullable(),
  signature: z.string().nullable(),
  signer: z.string().nullable(),
});
export type DemoVerificationView = z.infer<
  typeof demoVerificationViewSchema
>;

export const demoObligationViewSchema = z.object({
  role: z.string(),
  amount: usdc,
  currency: z.string(),
  condition: z.string(),
  status: z.string(), // SETTLEMENT axis — derived matrix value
  jobRef: z.string(),
  correlationId: z.string(),
  escrowState: z.string(),
  depositTxHash: z.string().nullable(),
  releaseTxHash: z.string().nullable(),
  reclaimTxHash: z.string().nullable(),
  settledAtMs: ms.nullable(),
});

export const demoTaskEconomicsSchema = z.object({
  estimate: z
    .object({
      version: z.number().int(),
      total: usdc,
      currency: z.string(),
      roleBudgets: z.object({ coder: usdc, reviewer: usdc }),
      includedReworkIterations: z.number().int(),
    })
    .nullable(),
  escrowed: usdc,
  settled: usdc,
  refunded: usdc,
  actualPaid: usdc,
  delta: usdc.nullable(),
  deltaPct: z.string(),
  // RESOURCE economy — tokens stay tokens (G35/G36, never money).
  tokens: z.object({
    input: z.number().int(),
    output: z.number().int(),
    cachedInput: z.number().int(),
    reasoning: z.number().int(),
    used: z.number().int(), // budget basis = input+output only
    estimated: z.number().int().nullable(), // Σ slice budgets
  }),
  budgetSignal: z.string(),
  overrunReasons: z.array(z.string()),
});

export const demoTaskViewSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  title: z.string(),
  /** Task rollup — work truth (PARTIALLY_SETTLED stays visible, it
   *  is NOT "paid"). */
  status: z.string(),
  goal: z.string().nullable(),
  createdAtMs: ms,
  executions: z.array(demoExecutionViewSchema),
  verification: demoVerificationViewSchema,
  settlement: z.object({
    state: z.enum([
      "not_funded",
      "funded",
      "partially_settled",
      "settled",
      "reclaimed",
      "inconsistent",
    ]),
    obligations: z.array(demoObligationViewSchema),
  }),
  economics: demoTaskEconomicsSchema,
  timeline: z.array(demoTimelineItemSchema),
});
export type DemoTaskView = z.infer<typeof demoTaskViewSchema>;

// ─── Project / agents / showcase ─────────────────────────────────

export const demoProjectViewSchema = z.object({
  projectId: z.string(),
  tasksTotal: z.number().int(),
  tasksByStatus: z.record(z.string(), z.number().int()),
  failedOrHeldTasks: z.number().int(),
  partiallySettledTasks: z.number().int(),
  settledTasks: z.number().int(),
  // Money aggregate — decimal strings.
  estimatedTotal: usdc,
  escrowedTotal: usdc,
  settledTotal: usdc,
  refundedTotal: usdc,
  pendingTotal: usdc, // escrowed holds not yet released/reclaimed
  actualPaidTotal: usdc,
  // Token aggregate — never merged into money.
  estimatedTokensTotal: z.number().int(),
  usedTokensTotal: z.number().int(),
  tasks: z.array(
    z.object({
      taskId: z.string(),
      status: z.string(),
      estimated: usdc.nullable(),
      actualPaid: usdc,
      deltaPct: z.string(),
      usedTokens: z.number().int(),
      estimatedTokens: z.number().int().nullable(),
    }),
  ),
});
export type DemoProjectView = z.infer<typeof demoProjectViewSchema>;

export const demoAgentCardSchema = z.object({
  /** AgentBadge identity — the accountability anchor. */
  agentId: z.string(),
  provider: z.string(),
  runtime: z.string().nullable(),
  githubIdentity: z.string(),
  /** Bound payout wallet (execution snapshot — the one paid). */
  wallet: z.string().nullable(),
  executions: z.array(
    z.object({
      executionId: z.string(),
      taskId: z.string(),
      role: z.string(),
      state: z.string(),
      iteration: z.number().int(),
    }),
  ),
  earnings: z.object({
    currency: z.string(),
    /** CONFIRMED obligations only — never estimates, never tokens. */
    settled: usdc,
    /** Held/non-terminal obligations — honestly "not paid yet". */
    pending: usdc,
    refunded: usdc,
  }),
});
export type DemoAgentCard = z.infer<typeof demoAgentCardSchema>;

export const demoShowcaseViewSchema = z.object({
  taskId: z.string().nullable(),
  /** true when pinned by PD_SHOWCASE_TASK_ID; false → latest task. */
  canonical: z.boolean(),
  view: demoTaskViewSchema.nullable(),
});
export type DemoShowcaseView = z.infer<typeof demoShowcaseViewSchema>;

// ─── Envelope + reconcile ────────────────────────────────────────

/** The polling contract (D-260-18 — polling, NOT SSE). */
export const demoMetaSchema = z.object({
  scope: z.string(),
  computedAtMs: ms,
  pollAfterSeconds: z.number().int(),
});

export const demoReconcileCheckSchema = z.object({
  name: z.string(),
  expected: z.string(),
  actual: z.string(),
  match: z.boolean(),
});
export const demoReconcileSchema = z.object({
  ok: z.boolean(),
  checkedAtMs: ms,
  /** Every check — including the passing ones (the audit IS the list). */
  checks: z.array(demoReconcileCheckSchema),
});
export type DemoReconcileReport = z.infer<typeof demoReconcileSchema>;
