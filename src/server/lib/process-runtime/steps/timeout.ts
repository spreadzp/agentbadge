/**
 * SLICE-245-6 (EPIC-245): `system.timeout` — durable deadline watchdog.
 *
 * Reach the step → DEFERRED to `deadline` (journal holds the wake —
 * the deadline survives restart via the 245-5 sweeper). At/past the
 * deadline the step "fires": if the workflow has a continuation
 * (any step dependsOn this one) → DONE {timedOut:true} — that
 * continuation IS the timeout path (v1 linear DAG, D-235-25);
 * if nothing follows → terminal FAILED STEP_TIMEOUT.
 */
import { z } from "zod";
import type { ExecutorPort, InstancePort } from "../ports";
import type { RuntimeWorkflowDefinition } from "../types";

export const TIMEOUT_STEP_TYPE = "system.timeout";
export const STEP_TIMEOUT = "STEP_TIMEOUT";
export const TIMEOUT_INVALID_PAYLOAD = "TIMEOUT_INVALID_PAYLOAD";

const TimeoutPayload = z.object({
  deadline: z.string().min(1).max(64),
});

type TimeoutDeps = {
  instances?: InstancePort;
  resolveWorkflow?: (
    workflowId: string,
    version: string,
  ) => RuntimeWorkflowDefinition | undefined;
};

export const timeoutExecutor: ExecutorPort = {
  stepTypes: [TIMEOUT_STEP_TYPE],
  async execute(command, ctx) {
    const parsed = TimeoutPayload.safeParse(command.payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        status: "FAILED",
        reasonCode: TIMEOUT_INVALID_PAYLOAD,
        message: `payload.deadline required (${issue?.path.join(".")}: ${issue?.message})`,
      };
    }
    const at = Date.parse(parsed.data.deadline);
    if (Number.isNaN(at)) {
      return {
        status: "FAILED",
        reasonCode: TIMEOUT_INVALID_PAYLOAD,
        message: `payload.deadline is not a valid timestamp`,
      };
    }
    if (ctx.now() < at) {
      return {
        status: "DEFERRED",
        scheduledAt: new Date(at).toISOString(),
        note: "system.timeout: armed until deadline",
      };
    }
    // Deadline fired — is there a downstream (timeout-path) step?
    const deps = ctx.deps as TimeoutDeps;
    const instance = await deps.instances?.get(command.processInstanceId);
    const wf = instance
      ? deps.resolveWorkflow?.(instance.workflowId, instance.version)
      : undefined;
    const hasContinuation =
      wf?.steps.some((s) => s.dependsOn.includes(command.stepId)) ?? false;
    if (hasContinuation) {
      return {
        status: "DONE",
        result: { timedOut: true, deadline: parsed.data.deadline },
      };
    }
    return {
      status: "FAILED",
      reasonCode: STEP_TIMEOUT,
      message: `deadline ${parsed.data.deadline} fired with no timeout path`,
    };
  },
};
