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
      value: principal.slice(0, 512),
    },
  ],
});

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
    // Nothing to retry without a FAILED row — refuse BEFORE a
    // command is minted so an operator loop can't flood rows.
    const lastFailed = [...view.history]
      .reverse()
      .find((h) => h.stepId === stepId && h.status === "FAILED");
    if (!lastFailed) {
      return errorResponse(
        c,
        409,
        ErrorCodes.CONFLICT,
        "step has no failed attempt to retry",
      );
    }
    // Retry of THIS failure's ROOT (R6 H-1): when the newest FAILED
    // row is itself a RetryStep envelope, follow its retryOf link to
    // the originating non-system command — every retry then points
    // at the same target, occurrence is a real ordinal, and chain
    // depth stays 1 (bounded 8 hops like the kernel's source walk).
    const byId = new Map(view.history.map((h) => [h.commandId, h]));
    let target = lastFailed;
    for (let hops = 0; hops < 8 && target.kind === "RetryStep"; hops++) {
      const link = (target.payload as { retryOf?: unknown } | null)?.retryOf;
      const next = typeof link === "string" ? byId.get(link) : undefined;
      if (!next) break;
      target = next;
    }
    const occurrence = view.history.filter(
      (h) =>
        h.kind === "RetryStep" &&
        h.stepId === stepId &&
        (h.payload as { retryOf?: unknown } | null)?.retryOf ===
          target.commandId,
    ).length;
    const command: ExecutionCommand = {
      commandId: systemCommandId("RetryStep", id, stepId, occurrence),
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
