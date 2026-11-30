/**
 * SLICE-245-6 (EPIC-245): `system.notify` — side-effect seam.
 *
 * Delivers {channel, message} through the injected NotifyPort.
 * Channel impls ship with their epics; an unconfigured port is a
 * bounded FAILED — notify is a declared step, never a silent no-op.
 *
 * `channel` resolution (245-9 audit M-3): a workflow-pinned
 * step.config.channel wins over caller payload — the caller can't
 * reroute a notification the definition addressed.
 */
import { z } from "zod";
import type { ExecutorPort, NotifyPort } from "../ports";

export const NOTIFY_STEP_TYPE = "system.notify";
export const NOTIFY_CHANNEL_UNCONFIGURED = "NOTIFY_CHANNEL_UNCONFIGURED";
export const NOTIFY_INVALID_PAYLOAD = "NOTIFY_INVALID_PAYLOAD";

const NotifyPayload = z.object({
  channel: z.string().min(1).max(64),
  message: z.string().min(1).max(4_000),
});

export const notifyExecutor: ExecutorPort = {
  stepTypes: [NOTIFY_STEP_TYPE],
  // At-least-once either way: a crash between send and journal write
  // re-sends on any journal — durability can't prevent the duplicate,
  // so the volatile guard doesn't buy safety here (R2 M-6).
  allowsVolatileJournal: true,
  async execute(command, ctx) {
    const pinned = ctx.step?.config?.channel;
    const raw =
      pinned !== undefined
        ? { ...(command.payload as Record<string, unknown>), channel: pinned }
        : command.payload;
    const parsed = NotifyPayload.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        status: "REJECTED",
        reasonCode: NOTIFY_INVALID_PAYLOAD,
        message: `{channel,message} required (${issue?.path.join(".")}: ${issue?.message})`,
      };
    }
    const port = (ctx.deps as { notifyPort?: NotifyPort }).notifyPort;
    if (!port) {
      return {
        status: "FAILED",
        reasonCode: NOTIFY_CHANNEL_UNCONFIGURED,
        message: `no NotifyPort configured for channel "${parsed.data.channel}"`,
      };
    }
    return port.send(
      { channel: parsed.data.channel, message: parsed.data.message },
      ctx,
    );
  },
};
