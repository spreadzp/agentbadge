/**
 * SLICE-245-6 (EPIC-245): `system.gate` — quality-gate seam.
 *
 * The 244 gate model plugs in here later; v1 is the honest interface:
 *   RELEASE → DONE (continue)
 *   HOLD    → DEFERRED re-check (provider holdMs or 60s default)
 *   DISPUTED→ DEFERRED re-check (provider holdMs or 300s default)
 *   REJECT  → FAILED GATE_REJECTED
 * Absent provider → DEFERRED GATE_PROVIDER_UNCONFIGURED (245-9 audit
 * M-9): fail-closed is "never releases", not "fails the instance" —
 * the step waits for a provider to be wired instead of halting every
 * process that reaches it.
 */
import type { ExecutorPort, GatePort, InstancePort } from "../ports";
import type { RuntimeWorkflowDefinition } from "../types";

export const GATE_STEP_TYPE = "system.gate";
export const GATE_PROVIDER_UNCONFIGURED = "GATE_PROVIDER_UNCONFIGURED";
export const GATE_REJECTED = "GATE_REJECTED";
export const GATE_HOLD_MAX = "GATE_HOLD_MAX";
export const GATE_HOLD_MS = 60_000;
export const GATE_DISPUTED_MS = 300_000;
/** R2 nit: DEFERRED cycles count via ctx.attempt — a HOLD/DISPUTED/
 *  unconfigured gate can't re-defer forever; the last cycle fails. */
const GATE_MAX_ATTEMPTS = 200;
/** Provider-suggested hold is clamped — a NaN/absurd holdMs can't
 *  throw RangeError in toISOString or park the step forever (M-9). */
const GATE_HOLD_CAP_MS = 3_600_000;

const holdMs = (v: number | undefined, fallback: number): number =>
  Number.isFinite(v) && v! > 0 ? Math.min(v!, GATE_HOLD_CAP_MS) : fallback;

type GateDeps = {
  gatePort?: GatePort;
  instances?: InstancePort;
  resolveWorkflow?: (
    workflowId: string,
    version: string,
  ) => RuntimeWorkflowDefinition | undefined;
};

export const gateExecutor: ExecutorPort = {
  stepTypes: [GATE_STEP_TYPE],
  // Evaluate+defer is idempotent — safe on a volatile journal (R2 M-6).
  allowsVolatileJournal: true,
  async execute(command, ctx) {
    const deps = ctx.deps as GateDeps;
    if ((ctx.attempt ?? 1) >= GATE_MAX_ATTEMPTS) {
      return {
        status: "FAILED",
        reasonCode: GATE_HOLD_MAX,
        message: `gate deferred ${ctx.attempt} cycles — bounded, not infinite`,
      };
    }
    if (!deps.gatePort) {
      return {
        status: "DEFERRED",
        scheduledAt: new Date(ctx.now() + GATE_HOLD_MS).toISOString(),
        note: `${GATE_PROVIDER_UNCONFIGURED}: waiting for a GatePort`,
      };
    }
    const instance = await deps.instances?.get(command.processInstanceId);
    const wf = instance
      ? deps.resolveWorkflow?.(instance.workflowId, instance.version)
      : undefined;
    const step = wf?.steps.find((s) => s.stepId === command.stepId);
    const v = await deps.gatePort.evaluate({ command, instance: instance ?? undefined, step }, ctx);
    switch (v.verdict) {
      case "RELEASE":
        return { status: "DONE", result: { verdict: v.verdict, reason: v.reason } };
      case "HOLD":
        return {
          status: "DEFERRED",
          scheduledAt: new Date(ctx.now() + holdMs(v.holdMs, GATE_HOLD_MS)).toISOString(),
          note: `system.gate HOLD: ${v.reason ?? "re-check"}`,
        };
      case "DISPUTED":
        return {
          status: "DEFERRED",
          scheduledAt: new Date(ctx.now() + holdMs(v.holdMs, GATE_DISPUTED_MS)).toISOString(),
          note: `system.gate DISPUTED: ${v.reason ?? "re-check"}`,
        };
      case "REJECT":
        return {
          status: "FAILED",
          reasonCode: GATE_REJECTED,
          message: v.reason ?? "gate rejected",
        };
    }
  },
};
