/**
 * SLICE-245-4 (EPIC-245, D-245-Q6): ops read-route for the process
 * runtime — GET /api/v1/process/:id behind operatorAuth. Read-only:
 * status, currentSteps, bounded journal tail — no mutations.
 *
 * Feature gate (D-245): PROCESS_RUNTIME_ENABLED off → 404 before
 * auth, so the surface doesn't advertise its auth requirement.
 */
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { getConfig } from "../../../config/env";
import { getDatabase } from "../../lib/database";
import { errorResponse } from "../../lib/error-response";
import { ErrorCodes } from "../../lib/error-codes";
import {
  pickOperatorStores,
  type OperatorStore,
} from "../../lib/operators";
import { operatorAuth } from "../../middleware/operatorAuth";
import {
  capabilityGate,
  lazyOperatorAuth,
} from "../../middleware/operator-gate";
import { getProcess } from "../../lib/process-runtime/instance";
import {
  PROCESS_INSTANCE_ID_RE,
  systemCommandId,
  type ExecutionCommand,
} from "../../lib/process-runtime/commands";
import { STEP_ID_RE } from "../../lib/process-runtime/types";
import { dispatchSystem, type DispatchDeps } from "../../lib/process-runtime/dispatch";
import { definitionHash } from "../../lib/process-runtime/workflows";
import {
  buildRuntimeDispatchDeps,
  resolveRuntimeWorkflow,
} from "../../wiring/process-runtime-deps";
import { getPrincipal } from "../../middleware/operatorAuth";
import type { JournalPort } from "../../lib/process-runtime/ports";
import type { ActorRef } from "../../lib/process-runtime/types";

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
    { namespace: "runtime:process-ops", referenceType: "id", value: "ops-retry" },
    { namespace: "ops:operator", referenceType: "id", value: principal.slice(0, 512) },
  ],
});

export interface ProcessOpsDeps {
  journal?: JournalPort;
  operatorStore?: OperatorStore;
  /** Feature-gate override for tests; default reads live config. */
  enabled?: () => boolean;
  /** DispatchDeps for the retry endpoint — tests inject a fake;
   *  default builds the shared prod wiring (R3 H-5). */
  runtimeDeps?: () => DispatchDeps;
}

export function createProcessOpsRoutes(deps: ProcessOpsDeps = {}): Hono {
  const routes = new Hono();
  const auth = deps.operatorStore
    ? operatorAuth(deps.operatorStore)
    : lazyOperatorAuth(() => pickOperatorStores(getDatabase()));
  const journal = (): JournalPort =>
    deps.journal ?? (getDatabase().processJournal as JournalPort);
  const runtimeDeps = (): DispatchDeps =>
    deps.runtimeDeps?.() ?? buildRuntimeDispatchDeps();
  const enabled = (): boolean =>
    deps.enabled?.() ?? getConfig().processRuntime?.enabled ?? false;

  routes.get(
    "/api/v1/process/:id",
    describeRoute({
      tags: ["Process Runtime"],
      summary: "Get process instance (admin)",
      description:
        "Ops read surface — instance status, currentSteps and the " +
        "bounded journal tail (attempts, newest last). Requires an " +
        "operator credential.",
      responses: {
        200: { description: "Process instance + journal tail" },
        401: { description: "Missing/invalid operator credential" },
        404: { description: "Unknown instance id or runtime disabled" },
      },
    }),
    // Feature gate FIRST: off → 404, no auth probing on a dead surface.
    async (c, next) => {
      if (!enabled()) {
        return errorResponse(
          c,
          404,
          ErrorCodes.REQUEST_NOT_FOUND,
          "process runtime disabled",
        );
      }
      return next();
    },
    auth,
    capabilityGate(),
    async (c) => {
      const id = c.req.param("id");
      if (!PROCESS_INSTANCE_ID_RE.test(id)) {
        return errorResponse(
          c,
          404,
          ErrorCodes.REQUEST_NOT_FOUND,
          "process instance not found",
        );
      }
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
      const limitQ = c.req.query("limit");
      const limit = limitQ
        ? Math.min(Math.max(1, Number(limitQ) || 0), 200)
        : 50;
      const p = view.instance;
      // R2 nit: drift = the def NOW registered under (id, version)
      // differs from the hash pinned into this instance's init row.
      const def = resolveRuntimeWorkflow(p.workflowId, p.version);
      const initHash = (view.history.find((e) => e.stepId === "$init")
        ?.payload as { definitionHash?: string } | undefined)
        ?.definitionHash;
      const definitionDrift =
        def !== undefined &&
        initHash !== undefined &&
        initHash !== definitionHash(def);
      return c.json({
        process: {
          id: p.id,
          workflowId: p.workflowId,
          version: p.version,
          status: p.status,
          currentSteps: p.currentSteps,
          definitionMissing: view.definitionMissing,
          definitionDrift,
          // R5 M-11: surface the history-window flag — past
          // HISTORY_READ_LIMIT the projection can misread
          // COMPLETED/CANCELLED as ACTIVE and ops must know it.
          truncated: view.truncated,
        },
        journal: view.history.slice(-limit).map((e) => ({
          commandId: e.commandId,
          stepId: e.stepId,
          kind: e.kind,
          status: e.status,
          attempt: e.attempt,
          result: e.result,
          lastError: e.lastError,
          scheduledAtMs: e.scheduledAtMs,
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
        })),
      });
    },
  );

  /**
   * POST /api/v1/process/:id/steps/:stepId/retry — operator recovery
   * for a FAILED step (R3 H-1/M-2): issues a runtime RetryStep
   * system command through the same check series — the step's
   * FAILED terminal row is the only path that admits re-entry, and
   * the deterministic sys: id pins (kind,pid,step) so a forged
   * retry can never impersonate another step's wake.
   */
  routes.post(
    "/api/v1/process/:id/steps/:stepId/retry",
    describeRoute({
      tags: ["Process Runtime"],
      summary: "Retry a failed step (operator)",
      description:
        "Issues a RetryStep system command for a FAILED step on an " +
        "ACTIVE-or-FAILED instance — operator recovery, dedup'd per " +
        "request. Requires an operator credential.",
      responses: {
        200: { description: "Retry command outcome" },
        401: { description: "Missing/invalid operator credential" },
        404: { description: "Unknown instance id or runtime disabled" },
      },
    }),
    async (c, next) => {
      if (!enabled()) {
        return errorResponse(
          c,
          404,
          ErrorCodes.REQUEST_NOT_FOUND,
          "process runtime disabled",
        );
      }
      return next();
    },
    auth,
    capabilityGate(),
    async (c) => {
      const id = c.req.param("id");
      const stepId = c.req.param("stepId");
      if (!PROCESS_INSTANCE_ID_RE.test(id) || !STEP_ID_RE.test(stepId)) {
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
      // The FAILED row this retry targets + the deterministic
      // occurrence (R4 M-2, R5 M-2): retries of THIS failure count —
      // a re-issued request lands the SAME sys id and dedups, while a
      // retry of a LATER failure mints a new id. Counting all
      // RetryStep rows let a denied/double-clicked request consume
      // ordinals the next failure's retry then skipped.
      const lastFailed = [...view.history]
        .reverse()
        .find((h) => h.stepId === stepId && h.status === "FAILED");
      const occurrence = view.history.filter(
        (h) =>
          h.kind === "RetryStep" &&
          h.stepId === stepId &&
          (h.payload as { retryOf?: unknown } | null)?.retryOf ===
            lastFailed?.commandId,
      ).length;
      const command: ExecutionCommand = {
        commandId: systemCommandId("RetryStep", id, stepId, occurrence),
        processInstanceId: id,
        stepId,
        kind: "RetryStep",
        // The retry targets a specific failure — the stored commandId
        // makes the row self-describing for audit.
        payload: { retryOf: lastFailed?.commandId },
        actorRef: opsSystemActor(getPrincipal(c)?.id ?? "unknown"),
        // Deterministic per logical retry (the target failure's own
        // timestamp) — a re-issued request is byte-identical and
        // replays, never REPLAY_MISMATCH on a benign double-submit.
        issuedAt: lastFailed?.createdAt ?? new Date(0).toISOString(),
      };
      const out = await dispatchSystem(command, runtimeDeps());
      const status =
        out.status === "DENIED" || out.status === "FAILED" ? 422 : 200;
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
    },
  );
  return routes;
}
