/**
 * SLICE-245-1 (EPIC-245, D-245-Q6/Q9/Q10): kernel ports — interfaces
 * only, no implementations. The kernel never imports domain code:
 * adapters (245-7), stores (245-2) and seams (245-6) satisfy these
 * structurally and are INJECTED, like BoardStoreBackend in
 * lib/board/dispatch.ts.
 */
import type { ExecutionCommand } from "./commands";
import type { ProcessInstance } from "./instance";
import type { ActorRef, EvidenceRef, RuntimeProcessStep } from "./types";

// ---------- shared context + outcome ----------

/**
 * ExecutorContext — what every executor gets. `deps` is deliberately
 * an open record: domain adapters narrow it to their own deps shape
 * (EconLedgerStore, HopJobExecutor…) at their boundary; the kernel
 * stays domain-free.
 */
export interface ExecutorContext {
  now: () => number;
  deps: Record<string, unknown>;
  /**
   * The workflow step being executed — dispatch resolves it during
   * runSystemChecks and passes it through so a multi-stepType port
   * (e.g. the SC adapter serving offer..verify) can route on
   * `step.stepType`. Optional only for seams that predate it.
   */
  step?: RuntimeProcessStep;
  /**
   * The process instance the step belongs to (245-9 R2 audit H-3):
   * adapters bind payload ids (e.g. shipmentId) to the instance's
   * start context, never to caller-chosen fields alone.
   */
  instance?: ProcessInstance;
  /**
   * The wallet ref the ownership check actually matched (R2 H-1):
   * when present, this — not the first wallet in actorRef — is the
   * identity a money executor must act as, so the checked identity
   * and the spent identity cannot diverge.
   */
  matchedWallet?: { namespace: string; value: string };
  /** Abort signal — fires on executor timeout so an adapter can skip
   *  starting the domain call instead of orphaning it (R2 M-4). */
  signal?: AbortSignal;
  /** Journal attempt counter (R2 nit) — lets a deferring executor
   *  bound its own retry loop (gate HOLD cap). */
  attempt?: number;
  /** Deployment eip155 chainId (R3 H-4) — wallet matching pins this
   *  chain; foreign chains are different identities. */
  runtimeChainId?: number;
  /**
   * Step-scoped idempotency key (R4 audit H-3): `pid:stepId` — an
   * executor reaching an external system can pass it as the dedup key
   * so a retried/orphaned attempt cannot double-commit an effect.
   * The kernel-level guard is the sibling-row single-flight check;
   * this key is the executor-facing half of the contract.
   */
  idempotencyKey?: string;
  /**
   * Opaque pre-effect recovery annotations already durable on this journal
   * row (234-51). The kernel transports them; domain executors own their
   * schema. `recordChainEffectIntent` is lease-fenced and must land before
   * broadcasting an external effect — false means ownership/durability was
   * not proven and the effect must not be attempted.
   */
  chainEffectIntents?: unknown[];
  recordChainEffectIntent?: (intent: unknown) => Promise<boolean>;
}

/**
 * ExecutionOutcome — the executor's answer. DONE carries an opaque
 * domain result; FAILED carries a bounded reason; DEFERRED is how a
 * step asks the journal for a scheduled wakeup (system.wait, 245-6)
 * — the sweeper re-dispatches at scheduledAt.
 */
export type ExecutionOutcome =
  | { status: "DONE"; result?: Record<string, unknown> }
  | {
      status: "FAILED";
      reasonCode: string;
      message: string;
      /** Effect committed but the journal/ledger write didn't
       *  (R8 M-2) — lands in the row's result like the sweeper's
       *  LEASE_EXPIRED flag; an ops surface can alert on it and the
       *  retry route re-drives convergence. */
      needsReconcile?: boolean;
    }
  /**
   * REJECTED (245-9 audit H-3): the executor REFUSED the command —
   * boundary/validation errors that never ran domain code. Journal
   * leg is CANCELLED (like a deny), never FAILED: a malformed command
   * must not mark the step or the instance failed.
   */
  | { status: "REJECTED"; reasonCode: string; message: string }
  | { status: "DEFERRED"; scheduledAt: string; note?: string };

// ---------- executor ----------

/**
 * ExecutorPort — a domain/system executor. `stepTypes` declares the
 * namespaced step types it handles (`supply-chain.handoff`,
 * `system.wait`); `domain` optionally scopes registration for
 * domain-wide executors (D-245-Q10: SupplyChainExecutorAdapter wraps
 * existing functions — money guards stay in domain code).
 */
export interface ExecutorPort {
  readonly stepTypes: readonly string[];
  readonly domain?: string;
  /**
   * Volatile-journal opt-out (245-9 R2 audit M-6): an executor that
   * only performs pure/idempotent work may declare this; every other
   * stepType — money today, future side-effecting domains tomorrow —
   * is refused on a volatile journal unless deps.allowVolatileJournal.
   * Inverted from the round-1 prefix allowlist: side effects are the
   * DEFAULT assumption, purity must be declared.
   */
  readonly allowsVolatileJournal?: boolean;
  execute(
    command: ExecutionCommand,
    ctx: ExecutorContext,
  ): Promise<ExecutionOutcome>;
}

/**
 * Resolution seam: stepType → executor. The registry (245-4) resolves
 * `system.*` to built-ins (245-6) and domain stepTypes to registered
 * adapters; an unresolvable stepType is a fail-closed DENY, never a
 * silent skip.
 */
export interface ExecutorResolverPort {
  resolve(stepType: string): ExecutorPort | undefined;
}

// ---------- ledger / verifier / escrow seams ----------

/**
 * LedgerPort — read of BUSINESS truth (ADR-03: the econ ledger is the
 * SoT; the execution journal is technical and never written into
 * econ-events). Minimal honest surface v1: the stream length is the
 * replay/idempotency anchor domain adapters compose against (seqFor
 * parity, 245-7).
 */
export interface LedgerPort {
  seqFor(source: string, sourceId: string): Promise<number>;
}

export type VerifyOutcome =
  | { status: "VERIFIED" }
  | { status: "REJECTED"; reasonCode: string; message: string };

/**
 * VerifierPort — evidence verification seam (SubmitEvidence flows and
 * verification-heavy domains). v1 interface only; first impl arrives
 * with the domain that needs it.
 */
export interface VerifierPort {
  verify(
    evidence: EvidenceRef,
    ctx: ExecutorContext,
  ): Promise<VerifyOutcome>;
}

/** Escrow ops the runtime may mediate for future domains (249+). */
export interface EscrowHoldRequest {
  escrowId: string;
  /** Decimal string — codebase money convention (DECIMAL_USDC). */
  amount: string;
  currency: string;
  payee: ActorRef;
}

export interface EscrowPort {
  hold(
    req: EscrowHoldRequest,
    ctx: ExecutorContext,
  ): Promise<ExecutionOutcome>;
  release(
    req: { escrowId: string },
    ctx: ExecutorContext,
  ): Promise<ExecutionOutcome>;
  refund(
    req: { escrowId: string; reason: string },
    ctx: ExecutorContext,
  ): Promise<ExecutionOutcome>;
}

// ---------- journal / instance + check-layer seams ----------
// Moved to ports-journal.ts / ports-checks.ts for the max-lines
// limit (same module — re-export keeps the import surface
// unchanged, settle.ts convention).
export * from "./ports-journal";
export * from "./ports-checks";
