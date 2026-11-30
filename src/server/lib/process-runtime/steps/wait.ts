/**
 * SLICE-245-6 (EPIC-245): `system.wait` — durable pause.
 *
 * Reach the step → DEFERRED to `until` (the journal row holds the
 * wake time — survives restart, sweeper re-drives the row). At/past
 * `until` → DONE: the re-run IS the completion, no extra state.
 */
import { z } from "zod";
import type { ExecutionOutcome, ExecutorPort } from "../ports";

export const WAIT_STEP_TYPE = "system.wait";
export const WAIT_INVALID_PAYLOAD = "WAIT_INVALID_PAYLOAD";

const WaitPayload = z.object({
  until: z.string().min(1).max(64),
});

const invalid = (message: string): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode: WAIT_INVALID_PAYLOAD,
  message,
});

export const waitExecutor: ExecutorPort = {
  stepTypes: [WAIT_STEP_TYPE],
  async execute(command, ctx) {
    const parsed = WaitPayload.safeParse(command.payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return invalid(`payload.until required (${issue?.path.join(".")}: ${issue?.message})`);
    }
    const at = Date.parse(parsed.data.until);
    if (Number.isNaN(at)) {
      return invalid(`payload.until is not a valid timestamp: "${parsed.data.until.slice(0, 64)}"`);
    }
    if (ctx.now() < at) {
      return {
        status: "DEFERRED",
        scheduledAt: new Date(at).toISOString(),
        note: "system.wait: deferred until wake",
      };
    }
    return { status: "DONE", result: { waitedUntil: parsed.data.until } };
  },
};
