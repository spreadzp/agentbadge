/**
 * SLICE-245-4 (EPIC-245): the retry handler for the ops route —
 * split from process.ts for the max-lines limit (same surface).
 * Issues a runtime RetryStep system command through the same check
 * series — the step's FAILED terminal row is the only path that
 * admits re-entry, and the deterministic sys: id pins
 * (kind,pid,step) so a forged retry can never impersonate another
 * step's wake.
 */
import type { Context } from "hono";

import { errorResponse } from "../../lib/error-response";
import { ErrorCodes } from "../../lib/error-codes";
import { getPrincipal } from "../../middleware/operatorAuth";
import {
  PROCESS_INSTANCE_ID_RE,
  systemCommandId,
  systemCommandIdFits,
  type ExecutionCommand,
} from "../../lib/process-runtime/commands";
import { getProcess } from "../../lib/process-runtime/instance";
import { STEP_ID_RE } from "../../lib/process-runtime/types";
import {
  dispatchSystem,
  type DispatchDeps,
} from "../../lib/process-runtime/dispatch";
import type { JournalPort } from "../../lib/process-runtime/ports";
import type { ActorRef } from "../../lib/process-runtime/types";
import { resolveRuntimeWorkflow } from "../../wiring/process-runtime-deps";

// R3 M-1: the real pid shape is `[\w:.-]{1,128}` (`proc:<uuid>`,
// `sc:<shipmentId>`) — the old /^proc_/ regex 404'd every live id.
// The stepId gate mirrors the command schema's own STEP_ID_RE (R5
// nit): a stepId this route admits must also parse as a command.

/** RetryStep rides the runtime SYSTEM actor — the route's operator
 *  credential IS the authorization, the command is runtime-issued.
 *  The operator principal rides as an externalReference (R4 M-2) so
 *  the journalled row records WHO authorized the retry.
 *  R5 H-1: namespaces must be `ns:sub` shape (NAMESPACE_RE) — a bare
 *  "ops" failed ActorRefSchema and denied every retry at parse. */
const opsSystemActor = (principal: string): ActorRef => ({
  type: "SYSTEM",
  externalReferences: [
    {
      namespace: "runtime:process-ops",
      referenceType: "id",
      value: "ops-retry",
    },
    {
      namespace: "ops:operator",
      referenceType: "id",
      // R8 Low-6: an empty principal value fails the command schema
      // and surfaces the misleading SYSTEM_KIND_EXTERNAL — degrade
      // to a recorded placeholder instead of a schema rejection.
      value: principal.slice(0, 512) || "unknown",
    },
  ],
});

/** Operator retry budget per step — bounds row growth from a loop. */
const MAX_STEP_RETRIES = 20;

/** The retryOf link of a journalled row (R7 H-1): a row's payload IS
 *  the whole stored ExecutionCommand, so the link lives at
 *  `payload.payload.retryOf` — one level inside the row payload. */
const storedRetryOf = (entry: {
  payload: unknown;
}): string | undefined => {
  const cmd = entry.payload as ExecutionCommand | null;
  const link = (cmd?.payload as { retryOf?: unknown } | undefined)?.retryOf;
  return typeof link === "string" ? link : undefined;
};

export const retryStepHandler =
  (journal: () => JournalPort, runtimeDeps: () => DispatchDeps) =>
  async (c: Context) => {
    const id = c.req.param("id");
    const stepId = c.req.param("stepId");
    if (
      !id ||
      !stepId ||
      !PROCESS_INSTANCE_ID_RE.test(id) ||
      !STEP_ID_RE.test(stepId)
    ) {
      return errorResponse(
        c,
        404,
        ErrorCodes.REQUEST_NOT_FOUND,
        "process instance not found",
      );
    }
    // The instance must exist before a retry command is minted —
    // dispatch re-proves it anyway, but a 404 here is the honest
    // "nothing to retry" answer.
    const view = await getProcess(id, {
      journal: journal(),
      resolveWorkflow: resolveRuntimeWorkflow,
    });
    if (!view) {
      return errorResponse(
        c,
        404,
        ErrorCodes.REQUEST_NOT_FOUND,
        "process instance not found",
      );
    }
    // Terminal instance or an over-cap history (R8 Low-4): a
    // CANCELLED/COMPLETED instance can never execute a retry, and a
    // truncated window can't prove the step-state precondition —
    // each POST used to land one CANCELLED row until the 20 cap.
    if (
      view.instance.status !== "ACTIVE" &&
      view.instance.status !== "FAILED"
    ) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        `instance is ${view.instance.status} — nothing can be retried`,
      );
    }
    if (view.truncated) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        "instance history exceeds the window — retry preconditions are undecidable",
      );
    }
    // The step must exist in the instance's pinned definition —
    // retrying a nonexistent step is a 404, not a CANCELLED row
    // (R6 M-4: each POST used to mint a fresh sys id and flood the
    // journal with RETRY_NOT_FAILED rows).
    const def = resolveRuntimeWorkflow(
      view.instance.workflowId,
      view.instance.version,
    );
    if (!def || !def.steps.some((s) => s.stepId === stepId)) {
      return errorResponse(
        c,
        404,
        ErrorCodes.REQUEST_NOT_FOUND,
        "step not found in the instance's workflow",
      );
    }
    // Current-state precondition (R7 H-1): the step is retryable when
    // its newest FAILED row is NOT followed by a DONE — "any FAILED
    // row ever" would let an operator re-run a recovered step, and a
    // CANCELLED retry row doesn't change the underlying failure.
    const stepRows = view.history.filter((h) => h.stepId === stepId);
    const lastFailed = [...stepRows]
      .reverse()
      .find((h) => h.status === "FAILED");
    const recovered =
      lastFailed !== undefined &&
      stepRows
        .slice(stepRows.indexOf(lastFailed) + 1)
        .some((h) => h.status === "DONE");
    if (!lastFailed || recovered) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        recovered
          ? "step already completed — nothing to retry"
          : "step has no failed attempt to retry",
      );
    }
    // Idempotent operator loop (R7 H-1): a live retry row already
    // carries the request — return its id instead of stacking rows.
    const liveRetry = stepRows.find(
      (h) =>
        h.kind === "RetryStep" &&
        (h.status === "PENDING" || h.status === "RUNNING"),
    );
    if (liveRetry) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        `retry already in flight: ${liveRetry.commandId}`,
      );
    }
    // Retry of THIS failure's ROOT (R6 H-1, corrected R7): a journal
    // row's payload IS the whole stored ExecutionCommand — retryOf
    // lives at payload.payload.retryOf, not payload.retryOf (the R6
    // read was one level up, so the walk never moved and every retry
    // minted id :0 → REPLAY_MISMATCH forever). Walk the stored link
    // ≤8 hops like the kernel's source walk.
    const byId = new Map(view.history.map((h) => [h.commandId, h]));
    let target = lastFailed;
    for (let hops = 0; hops < 8 && target.kind === "RetryStep"; hops++) {
      const next = byId.get(storedRetryOf(target) ?? "");
      if (!next) break;
      target = next;
    }
    // occurrence = ALL RetryStep rows for the step in ANY status
    // (R7 H-1): a denied `:0` retry must not replay its denial — the
    // next request mints `:1`. Bounded so a loop can't grow rows.
    const occurrence = stepRows.filter((h) => h.kind === "RetryStep").length;
    if (occurrence >= MAX_STEP_RETRIES) {
      return errorResponse(
        c,
        429,
        ErrorCodes.CONFLICT,
        `retry budget exhausted for step "${stepId}" (${MAX_STEP_RETRIES})`,
      );
    }
    const minted = systemCommandId("RetryStep", id, stepId, occurrence);
    if (!systemCommandIdFits(minted)) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        "pid/step encodes beyond the sys: command-id bound — step is unretryable",
      );
    }
    const command: ExecutionCommand = {
      commandId: minted,
      processInstanceId: id,
      stepId,
      kind: "RetryStep",
      // The retry targets a specific failure — the stored commandId
      // makes the row self-describing for audit.
      payload: { retryOf: target.commandId },
      actorRef: opsSystemActor(getPrincipal(c)?.id ?? "unknown"),
      // Deterministic per logical retry (the target failure's own
      // timestamp, normalized — the pg codec can return
      // non-ISO "YYYY-MM-DD HH:mm:ss+TZ" which the command schema's
      // z.iso.datetime rejects, R6 M-4): a re-issued request is
      // byte-identical and replays.
      issuedAt: (() => {
        const d = new Date(lastFailed.createdAt);
        return Number.isNaN(d.getTime())
          ? new Date(0).toISOString()
          : d.toISOString();
      })(),
    };
    const out = await dispatchSystem(command, runtimeDeps());
    const status = out.status === "DENIED" || out.status === "FAILED" ? 422 : 200;
    return c.json(
      {
        commandId: out.commandId,
        status: out.status,
        reasonCode: out.reasonCode,
        message: out.message,
        replayed: out.replayed,
      },
      status,
    );
  };
