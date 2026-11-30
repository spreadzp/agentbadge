/**
 * SLICE-245-9 R2 (EPIC-245): check-layer types + the tail legs —
 * split from checks.ts for the max-lines limit (same module;
 * checks.ts holds the ordered series, checks-actors.ts the identity
 * helpers). CHECK_DENY lives here to keep the graph acyclic.
 */
import type { ExecutionCommand } from "./commands";
import { sanitizeEcho } from "./text";
import { deepFreeze } from "./workflows/registry";
import type { ProcessInstance } from "./instance";
import type {
  ConsentPort,
  DelegationPort,
  ExecutorContext,
  ExpectedActorLookup,
  JournalEntryView,
  JournalPort,
  PolicyPort,
} from "./ports";
import type { RuntimeProcessStep, RuntimeWorkflowDefinition } from "./types";

// ---------- typed denials ----------

export const CHECK_DENY = {
  INSTANCE_NOT_FOUND: "INSTANCE_NOT_FOUND",
  INSTANCE_NOT_ACTIVE: "INSTANCE_NOT_ACTIVE",
  ACTOR_TYPE_MISMATCH: "ACTOR_TYPE_MISMATCH",
  ACTOR_MISMATCH: "ACTOR_MISMATCH",
  ACTOR_LOOKUP_UNCONFIGURED: "ACTOR_LOOKUP_UNCONFIGURED",
  ACTOR_LOOKUP_UNRESOLVED: "ACTOR_LOOKUP_UNRESOLVED",
  ACTOR_WALLET_REQUIRED: "ACTOR_WALLET_REQUIRED",
  CANCEL_NOT_AUTHORIZED: "CANCEL_NOT_AUTHORIZED",
  STEP_LOCKED: "STEP_LOCKED",
  KIND_NOT_ALLOWED: "KIND_NOT_ALLOWED",
  COMMAND_STATE: "COMMAND_STATE",
  WORKFLOW_UNRESOLVED: "WORKFLOW_UNRESOLVED",
  STEP_NOT_FOUND: "STEP_NOT_FOUND",
  STEP_ALREADY_DONE: "STEP_ALREADY_DONE",
  STEP_FAILED: "STEP_FAILED",
  STEP_NOT_EXECUTABLE: "STEP_NOT_EXECUTABLE",
  KIND_STEP_MISMATCH: "KIND_STEP_MISMATCH",
  DEPS_UNSATISFIED: "DEPS_UNSATISFIED",
  DELEGATION_DENIED: "DELEGATION_DENIED",
  CONSENT_DENIED: "CONSENT_DENIED",
  POLICY_DENIED: "POLICY_DENIED",
  POLICY_REQUIRES_APPROVAL: "POLICY_REQUIRES_APPROVAL",
  EXECUTOR_UNRESOLVED: "EXECUTOR_UNRESOLVED",
  EXECUTOR_ERROR: "EXECUTOR_ERROR",
  EXECUTOR_TIMEOUT: "EXECUTOR_TIMEOUT",
  LEASE_LOST: "LEASE_LOST",
  JOURNAL_VOLATILE: "JOURNAL_VOLATILE",
  HISTORY_TRUNCATED: "HISTORY_TRUNCATED",
  REPLAY_MISMATCH: "REPLAY_MISMATCH",
  SYSTEM_KIND_EXTERNAL: "SYSTEM_KIND_EXTERNAL",
  RETRY_NOT_FAILED: "RETRY_NOT_FAILED",
  RETRY_SOURCE_MALFORMED: "RETRY_SOURCE_MALFORMED",
  STEP_IN_FLIGHT: "STEP_IN_FLIGHT",
  COMMAND_ROW_MISMATCH: "COMMAND_ROW_MISMATCH",
  CHECK_ERROR: "CHECK_ERROR",
} as const;
export type CheckDenyCode = (typeof CHECK_DENY)[keyof typeof CHECK_DENY];

/** Policy REQUIRE_APPROVAL → sweeper re-check cadence. */
export const APPROVAL_RECHECK_MS = 300_000;

/**
 * The DEFAULT money stepType prefixes (R5 nit — single source):
 * dispatch-exec, checks-actors and sweeper-legs each carried a copy
 * — three lists that could silently drift. Money prefixes are
 * ADDITIVE (R3 H-4): deps.moneyStepPrefixes may only extend this.
 */
export const DEFAULT_MONEY_STEP_PREFIXES: readonly string[] = [
  "supply-chain.",
];

export const bound = (s: string, n = 200): string => sanitizeEcho(s, n);

export interface CheckContext {
  journal: JournalPort;
  /** Resolved by dispatch under the lock — null = instance not found. */
  instance: ProcessInstance | null;
  /** Resolved via DispatchDeps.resolveWorkflow — may be absent. */
  workflow?: RuntimeWorkflowDefinition;
  expectedActor?: ExpectedActorLookup;
  /**
   * Explicit opt-out of the actor-ownership layer (245-9 audit C-1):
   * without it, a missing lookup is fail-CLOSED, not "unconstrained".
   * Code-only dep — never env-reachable: production wiring passes a
   * real lookup; the flag exists for tests/dev seeds.
   */
  allowUnconstrainedActor?: boolean;
  /** eip155 chainId pin for wallet matching (R2 H-1). */
  runtimeChainId?: number;
  /** Money stepType prefixes — wallet identity required (R2 H-1). */
  moneyStepPrefixes?: readonly string[];
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Pass-through deps record shared with executors/seams. */
  deps: Record<string, unknown>;
  now: () => number;
}

export type CheckResult =
  /**
   * step === null → lifecycle command (CancelProcess): checks passed,
   * no workflow step to route — dispatch handles the transition.
   * matchedWallet: the wallet the ownership check verified (R2 H-1) —
   * executors act as THIS wallet, never the first ref in actorRef.
   */
  | {
      allowed: true;
      step: RuntimeProcessStep | null;
      matchedWallet?: { namespace: string; value: string };
      /**
       * RetryStep override (R4 audit H-1): the executor must run the
       * ORIGINAL verified command re-derived from the failed journal
       * row — its payload passes the adapter schema and its actorRef
       * is the actor authenticated at the original dispatch, never a
       * SYSTEM retry marker.
       */
      executeAs?: ExecutionCommand;
    }
  | { allowed: false; reasonCode: string; message: string }
  | { allowed: "defer"; reasonCode: string; message: string; deferMs: number };

export const deny = (
  reasonCode: string,
  message: string,
): Extract<CheckResult, { allowed: false }> => ({
  allowed: false,
  reasonCode,
  message: bound(message),
});
export const defer = (
  reasonCode: string,
  message: string,
  deferMs: number,
): CheckResult => ({
  allowed: "defer",
  reasonCode,
  message: bound(message),
  deferMs,
});

/**
 * Step-state leg: derive done/failed step sets from the bounded
 * history and enforce terminal semantics.
 *
 * FAILED counts only as the step's LATEST TERMINAL outcome (R3
 * H-1): only a DONE can supersede it — a CANCELLED denial row or a
 * RUNNING retry (incl. our own claimed row) must never mask the
 * halt, or a FAILED step would be re-enterable through any fresh
 * commandId / denial attempt. FAILED is terminal per step (audit
 * H-3): a re-attempt rides a new commandId but the step already
 * failed — only the runtime's own RetryStep (operator recovery)
 * may re-enter.
 */
export function stepStateLeg(
  command: ExecutionCommand,
  history: JournalEntryView[],
  instanceId: string,
):
  | { denied: Extract<CheckResult, { allowed: false }> }
  | { doneSteps: Set<string>; failedSteps: Set<string> } {
  const doneSteps = new Set(
    history.filter((h) => h.status === "DONE").map((h) => h.stepId),
  );
  const latestByStep = new Map<string, string>();
  for (const h of history) {
    if (h.status === "DONE" || h.status === "FAILED")
      latestByStep.set(h.stepId, h.status);
  }
  const failedSteps = new Set(
    [...latestByStep.entries()]
      .filter(([s, st]) => st === "FAILED" && !doneSteps.has(s))
      .map(([s]) => s),
  );
  if (failedSteps.has(command.stepId) && command.kind !== "RetryStep") {
    return {
      denied: deny(
        CHECK_DENY.STEP_FAILED,
        `step "${command.stepId}" already FAILED on ${instanceId}`,
      ),
    };
  }
  if (doneSteps.has(command.stepId)) {
    return {
      denied: deny(
        CHECK_DENY.STEP_ALREADY_DONE,
        `step "${command.stepId}" already DONE on ${instanceId}`,
      ),
    };
  }
  return { doneSteps, failedSteps };
}

/** Tail of the ordered series — seams + policy (shared by cancel). */
export async function finish(
  command: ExecutionCommand,
  ctx: CheckContext,
  execCtx: ExecutorContext,
  instance: ProcessInstance,
  step: RuntimeProcessStep | null,
  matchedWallet?: { namespace: string; value: string },
  executeAs?: ExecutionCommand,
): Promise<CheckResult> {
  // R5 H-4: the seams must evaluate the command that will actually
  // EXECUTE — on a retry path that is executeAs (the re-derived
  // domain command), never the RetryStep envelope. Passing the
  // envelope let a delegation/consent/policy decision match the
  // wrong kind/actor. R5 M-8: frozen — a mutating seam must not
  // rewrite the command the later legs and the executor evaluate.
  const effective = deepFreeze(executeAs ?? command);

  // ── 4. delegation seam (stub → 246) ──────────────────────────
  const del = ctx.delegation ? await ctx.delegation.check(effective, execCtx) : undefined;
  if (del && !del.allowed) {
    return deny(del.reasonCode ?? CHECK_DENY.DELEGATION_DENIED, del.message ?? "delegation denied");
  }

  // ── 5. consent seam (stub → 249) ─────────────────────────────
  const con = ctx.consent ? await ctx.consent.check(effective, execCtx) : undefined;
  if (con && !con.allowed) {
    return deny(con.reasonCode ?? CHECK_DENY.CONSENT_DENIED, con.message ?? "consent denied");
  }

  // ── 6. policy seam — optional; absent → ALLOW ────────────────
  if (ctx.policy) {
    const decision = await ctx.policy.evaluate(effective, {
      ...execCtx,
      instance,
      step: step ?? undefined,
    });
    if (decision.verdict === "DENY") {
      return deny(decision.reasonCode ?? CHECK_DENY.POLICY_DENIED, decision.message ?? "policy denied");
    }
    if (decision.verdict === "REQUIRE_APPROVAL") {
      return defer(
        decision.reasonCode ?? CHECK_DENY.POLICY_REQUIRES_APPROVAL,
        decision.message ?? "policy requires approval",
        APPROVAL_RECHECK_MS,
      );
    }
  }

  return {
    allowed: true,
    step,
    ...(matchedWallet ? { matchedWallet } : {}),
    ...(executeAs ? { executeAs } : {}),
  };
}
