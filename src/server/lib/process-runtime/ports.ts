/**
 * SLICE-245-1 (EPIC-245, D-245-Q6/Q9/Q10): kernel ports — interfaces
 * only, no implementations. The kernel never imports domain code:
 * adapters (245-7), stores (245-2) and seams (245-6) satisfy these
 * structurally and are INJECTED, like BoardStoreBackend in
 * lib/board/dispatch.ts.
 */
import type { ExecutionCommand } from "./commands";
import type { ActorRef, EvidenceRef } from "./types";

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
