/**
 * SLICE-245-1 (EPIC-245, D-245-Q6/Q9/Q10): kernel ports — interfaces
 * only, no implementations. The kernel never imports domain code:
 * adapters (245-7), stores (245-2) and seams (245-6) satisfy these
 * structurally and are INJECTED, like BoardStoreBackend in
 * lib/board/dispatch.ts.
 */
import type { ExecutionCommand } from "./commands";
import type { ProcessInstance } from "./instance";
import type { ActorRef, EvidenceRef, ProcessStep } from "./types";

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
  stepId: string;
  kind: string;
  status: JournalEntryStatus;
  attempt: number;
  result: unknown | null;
  lastError: string | null;
  scheduledAtMs: number | null;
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
  insert(
    args: JournalInsertArgs,
  ): Promise<{ entry: JournalEntryView; duplicate: boolean }>;
  getByCommandId(commandId: string): Promise<JournalEntryView | null>;
  claim(
    commandId: string,
    lease: { owner: string; untilMs: number },
  ): Promise<JournalEntryView | null>;
  complete(
    commandId: string,
    outcome: {
      status: "DONE" | "FAILED" | "CANCELLED";
      result?: unknown;
      lastError?: string;
    },
  ): Promise<JournalEntryView | null>;
  reschedule(
    commandId: string,
    args: {
      scheduledAtMs?: number | null;
      lastError?: string;
      incrementAttempt?: boolean;
    },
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

// ---------- check-layer seams (D-245-Q9) ----------

/** Verdict shape for the stub seams (delegation → 246, consent → 249). */
export interface SeamCheckVerdict {
  allowed: boolean;
  reasonCode?: string;
  message?: string;
}

/** Delegation seam — real impl ships with EPIC-246. Absent → pass. */
export interface DelegationPort {
  check(command: ExecutionCommand, ctx: ExecutorContext): Promise<SeamCheckVerdict>;
}

/** Consent seam — real impl ships with EPIC-249. Absent → pass. */
export interface ConsentPort {
  check(command: ExecutionCommand, ctx: ExecutorContext): Promise<SeamCheckVerdict>;
}

export type PolicyDecision =
  | { verdict: "ALLOW" }
  | { verdict: "DENY"; reasonCode?: string; message?: string }
  | { verdict: "REQUIRE_APPROVAL"; reasonCode?: string; message?: string };

/**
 * PolicyPort — domain policy seam (last layer of runSystemChecks,
 * D-245-Q9). Optional: no registered policy → ALLOW after the system
 * layers. REQUIRE_APPROVAL defers the attempt for a sweeper re-check.
 */
export interface PolicyPort {
  evaluate(
    command: ExecutionCommand,
    ctx: ExecutorContext & {
      instance?: ProcessInstance;
      step?: ProcessStep;
    },
  ): Promise<PolicyDecision>;
}

// ---------- system-step seams (245-6) ----------

/**
 * NotifyPort — `system.notify` side-effect seam. Channels are owned
 * by domain/epic code (TG/email impls land with their epics); a
 * missing port → bounded FAILED, never a silent no-op.
 */
export interface NotifyPort {
  send(
    req: { channel: string; message: string },
    ctx: ExecutorContext,
  ): Promise<ExecutionOutcome>;
}

export type GateVerdictKind = "RELEASE" | "HOLD" | "REJECT" | "DISPUTED";

export interface GateVerdict {
  verdict: GateVerdictKind;
  reason?: string;
  /** Provider-suggested re-check delay for HOLD/DISPUTED (ms). */
  holdMs?: number;
}

/**
 * GatePort — `system.gate` quality-gate seam: the point where the
 * 244 gate model plugs in (its impl is a later slice/epic). Absent
 * provider → fail-closed FAILED, explicit "provider not configured".
 */
export interface GatePort {
  evaluate(
    req: {
      command: ExecutionCommand;
      instance?: ProcessInstance;
      step?: ProcessStep;
    },
    ctx: ExecutorContext,
  ): Promise<GateVerdict>;
}

/**
 * ExpectedActorLookup — step ownership is domain knowledge (allowed
 * actors live in Policy per the contract), injected here as the
 * kernel-level auth leg: returns the ActorRef entitled to mutate the
 * step, or undefined for "unconstrained". Domain kinds only — system
 * commands are runtime-issued (SYSTEM actor by construction).
 */
export type ExpectedActorLookup = (
  command: ExecutionCommand,
  ctx: { step?: ProcessStep; instance?: ProcessInstance },
) => ActorRef | undefined;
