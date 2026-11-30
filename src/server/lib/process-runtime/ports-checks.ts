/**
 * SLICE-245-3/6/7 (EPIC-245): check-layer + system-step seams —
 * split from ports.ts for the max-lines limit (repo convention,
 * same module; re-exported from ports.ts so the import surface
 * stays unchanged).
 */
import type { ExecutionCommand } from "./commands";
import type { ProcessInstance } from "./instance";
import type { ExecutionOutcome, ExecutorContext } from "./ports";
import type { ActorRef, RuntimeProcessStep } from "./types";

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
      step?: RuntimeProcessStep;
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
      step?: RuntimeProcessStep;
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
  ctx: { step?: RuntimeProcessStep; instance?: ProcessInstance },
) => ActorRef | undefined;
