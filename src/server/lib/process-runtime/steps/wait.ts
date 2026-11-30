/**
 * SLICE-245-6 (EPIC-245): `system.wait` — durable pause.
 *
 * Reach the step → DEFERRED to `until` (the journal row holds the
 * wake time — survives restart, sweeper re-drives the row). At/past
 * `until` → DONE: the re-run IS the completion, no extra state.
 *
 * `until` resolution (245-9 audit M-3): a workflow-pinned
 * step.config.until wins over caller payload — a caller cannot move
 * a deadline the definition fixed.
 */
import { z } from "zod";
import type { ExecutionOutcome, ExecutorPort } from "../ports";

export const WAIT_STEP_TYPE = "system.wait";
export const WAIT_INVALID_PAYLOAD = "WAIT_INVALID_PAYLOAD";

const WaitPayload = z.object({
  until: z.string().min(1).max(64),
});

const reject = (message: string): ExecutionOutcome => ({
  status: "REJECTED",
  reasonCode: WAIT_INVALID_PAYLOAD,
  message,
});

export const waitExecutor: ExecutorPort = {
  stepTypes: [WAIT_STEP_TYPE],
  // Pure control flow — no durable effect, safe on a volatile
  // journal (R2 M-6 inverted guard opt-out).
  allowsVolatileJournal: true,
  async execute(command, ctx) {
    const pinned = ctx.step?.config?.until;
    const raw = pinned !== undefined ? { until: pinned } : command.payload;
    const parsed = WaitPayload.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return reject(`until required (${issue?.path.join(".")}: ${issue?.message})`);
    }
    const at = Date.parse(parsed.data.until);
    if (Number.isNaN(at)) {
      return reject(`until is not a valid timestamp: "${String(parsed.data.until).slice(0, 64)}"`);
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
