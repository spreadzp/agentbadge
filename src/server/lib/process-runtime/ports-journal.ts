/**
 * SLICE-245-2/3 (EPIC-245): journal + instance ports — split from
 * ports.ts for the max-lines limit (same module; ports.ts re-exports
 * the surface). The kernel never imports domain code or
 * @agentbadge/database — these are structural seams.
 */
import type { ProcessInstance } from "./instance";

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
      /**
       * Executor-bound retry leg (R4 audit M-1): bumps the row's
       * effect-attempt counter — only attempts that could have
       * committed a domain effect count toward the money cap;
       * check/defer/lease paths increment `attempt` but not this.
       */
      incrementEffectAttempt?: boolean;
      /**
       * Honest-deferral un-burn (R6 M-1, db ≥0.6.76): a DEFERRED
       * outcome declared BEFORE the domain call decrements the
       * marker the pre-executor markEffectBound just wrote — the
       * cap isn't consumed by a cycle that provably had no effect.
       */
      decrementEffectAttempt?: boolean;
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
  /**
   * Pre-executor effect marker (R5 audit M-5): a fenced RUNNING
   * write that bumps the row's result.effectAttempts BEFORE the
   * domain call — the honest "the executor entered" record. A crash
   * or lease-expiry mid-call still leaves the marker, so a recovered
   * row's counter reflects real executor entries rather than only
   * the cycles that reached an outcome mapper. null → fence lost.
   */
  markEffectBound(
    commandId: string,
    fence: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  /**
   * Lease-fenced opaque result merge while RUNNING (234-51): the kernel
   * uses it for pre-broadcast chain-effect recovery annotations. null →
   * ownership lost; the external effect must not be attempted.
   */
  mergeRunningResult(
    commandId: string,
    fence: { owner: string; untilMs: number },
    merge: (result: unknown | null) => unknown,
  ): Promise<JournalEntryView | null>;
  /** Retry variant of lease recovery — RUNNING → PENDING. */
  recoverExpiredReschedule(
    commandId: string,
    args: {
      scheduledAtMs?: number | null;
      lastError?: string;
      incrementAttempt?: boolean;
      /** Same as reschedule — a recovered money row counts an
       *  effect-ambiguous cycle toward the reconcile cap. */
      incrementEffectAttempt?: boolean;
      /** Same as reschedule (R6 M-1): honest-deferral un-burn. */
      decrementEffectAttempt?: boolean;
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
