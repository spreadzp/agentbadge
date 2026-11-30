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
}

/**
 * ExecutionOutcome — the executor's answer. DONE carries an opaque
 * domain result; FAILED carries a bounded reason; DEFERRED is how a
 * step asks the journal for a scheduled wakeup (system.wait, 245-6)
 * — the sweeper re-dispatches at scheduledAt.
 */
export type ExecutionOutcome =
  | { status: "DONE"; result?: Record<string, unknown> }
  | { status: "FAILED"; reasonCode: string; message: string }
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

// ---------- journal / instance ports (245-2/3, structural seam) ----------

export type JournalEntryStatus =
  | "PENDING"
  | "RUNNING"
  | "DONE"
  | "FAILED"
  | "CANCELLED";

/**
 * JournalEntryView — the kernel-local view of an ExecutionJournalEntry
 * row. Satisfied STRUCTURALLY by packages/database's
 * ExecutionJournalRecord (superset fields) — the kernel never imports
 * @agentbadge/database (purity contract).
 */
export interface JournalEntryView {
  commandId: string;
  processInstanceId: string;
  stepId: string;
  kind: string;
  status: JournalEntryStatus;
  attempt: number;
  result: unknown | null;
  lastError: string | null;
  scheduledAtMs: number | null;
  /** Active lease — null when the row carries none (245-9 R2 H-5:
   *  the sweeper's recovery write CASes on the OBSERVED lease). */
  leaseOwner: string | null;
  leaseUntilMs: number | null;
  /** Command payload — carries ProcessInitPayload on the init row. */
  payload: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface JournalInsertArgs {
  commandId: string;
  processInstanceId: string;
  stepId: string;
  kind: string;
  payload: unknown;
  /** Default "PENDING" — lifecycle rows (e.g. StartProcess) insert DONE. */
  status?: JournalEntryStatus;
  scheduledAtMs?: number | null;
}

/**
 * JournalPort — the slice of ProcessJournalStore dispatch needs.
 * InMemoryJournalStore / ProcessJournalRepository satisfy it via
 * structural typing (BoardStoreBackend precedent, D-245-Q3).
 */
export interface JournalPort {
  /**
   * Durability marker (245-9 audit M-10): true → restart loses dedup
   * state; dispatch refuses money stepTypes on a volatile journal
   * unless deps.allowVolatileJournal is set (tests/dev).
   */
  readonly volatile?: boolean;
  insert(
    args: JournalInsertArgs,
  ): Promise<{ entry: JournalEntryView; duplicate: boolean }>;
  getByCommandId(commandId: string): Promise<JournalEntryView | null>;
  claim(
    commandId: string,
    lease: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  /**
   * RUNNING → terminal. `fence` (REQUIRED — R2 H-5) pins the write to
   * the lease our claim landed (245-9 audit C-2): null → ownership
   * lost mid-run, the caller must NOT report a landed transition.
   */
  complete(
    commandId: string,
    outcome: {
      status: "DONE" | "FAILED" | "CANCELLED";
      result?: unknown;
      lastError?: string;
    },
    fence: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  reschedule(
    commandId: string,
    args: {
      scheduledAtMs?: number | null;
      lastError?: string;
      incrementAttempt?: boolean;
    },
    fence: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  /**
   * Sweeper lease-recovery write (R2 H-5): CAS on the row's OBSERVED
   * expired lease — pass the listed row's {leaseOwner, leaseUntilMs}.
   * A concurrent completion or a racing replica's recovery matches 0
   * rows → null. Terminal variant.
   */
  recoverExpiredComplete(
    commandId: string,
    outcome: {
      status: "DONE" | "FAILED" | "CANCELLED";
      result?: unknown;
      lastError?: string;
    },
    observedLease: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  /** Retry variant of lease recovery — RUNNING → PENDING. */
  recoverExpiredReschedule(
    commandId: string,
    args: {
      scheduledAtMs?: number | null;
      lastError?: string;
      incrementAttempt?: boolean;
    },
    observedLease: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  listByInstance(
    processInstanceId: string,
    opts?: { limit?: number },
  ): Promise<JournalEntryView[]>;
  /** PENDING rows due for dispatch: scheduledAtMs unset or <= nowMs (245-5). */
  listPending(
    nowMs: number,
    opts?: { limit?: number },
  ): Promise<JournalEntryView[]>;
  /** RUNNING rows whose lease expired (leaseUntilMs < nowMs) (245-5). */
  listExpiredLeases(
    nowMs: number,
    opts?: { limit?: number },
  ): Promise<JournalEntryView[]>;
}

/** InstancePort — instance lookup for dispatch. Store impl is 245-4's. */
export interface InstancePort {
  get(processInstanceId: string): Promise<ProcessInstance | null>;
}

// ---------- check-layer + system-step seams ----------
// Moved to ports-checks.ts for the max-lines limit (same module —
// re-export keeps the import surface unchanged, settle.ts convention).
export * from "./ports-checks";
