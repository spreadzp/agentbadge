/**
 * SLICE-245-6 (EPIC-245): `system.gate` — quality-gate seam.
 *
 * The 244 gate model plugs in here later; v1 is the honest interface:
 *   RELEASE → DONE (continue)
 *   HOLD    → DEFERRED re-check (provider holdMs or 60s default)
 *   DISPUTED→ DEFERRED re-check (provider holdMs or 300s default)
 *   REJECT  → FAILED GATE_REJECTED
 * Absent provider → FAILED GATE_PROVIDER_UNCONFIGURED — fail-closed,
 * a gate that can't evaluate never passes silently.
 */
import type { ExecutorPort, GatePort, InstancePort } from "../ports";
import type { RuntimeWorkflowDefinition } from "../types";

export const GATE_STEP_TYPE = "system.gate";
export const GATE_PROVIDER_UNCONFIGURED = "GATE_PROVIDER_UNCONFIGURED";
export const GATE_REJECTED = "GATE_REJECTED";
export const GATE_HOLD_MS = 60_000;
export const GATE_DISPUTED_MS = 300_000;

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
  async execute(command, ctx) {
    const deps = ctx.deps as GateDeps;
    if (!deps.gatePort) {
      return {
        status: "FAILED",
        reasonCode: GATE_PROVIDER_UNCONFIGURED,
        message: "no GatePort configured — provider not configured",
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
          scheduledAt: new Date(ctx.now() + (v.holdMs ?? GATE_HOLD_MS)).toISOString(),
          note: `system.gate HOLD: ${v.reason ?? "re-check"}`,
        };
      case "DISPUTED":
        return {
          status: "DEFERRED",
          scheduledAt: new Date(ctx.now() + (v.holdMs ?? GATE_DISPUTED_MS)).toISOString(),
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
