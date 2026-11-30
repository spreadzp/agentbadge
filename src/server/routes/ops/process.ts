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
  definitionHash,
  getDefinition,
} from "../../lib/process-runtime/workflows";
import type { JournalPort } from "../../lib/process-runtime/ports";

/** Instance ids are `proc_`-prefixed (R2 nit: bound the param before
 *  it hits the store — an arbitrary string is not an id). */
const ID_RE = /^proc_[A-Za-z0-9_-]{1,80}$/;

export interface ProcessOpsDeps {
  journal?: JournalPort;
  operatorStore?: OperatorStore;
  /** Feature-gate override for tests; default reads live config. */
  enabled?: () => boolean;
}

export function createProcessOpsRoutes(deps: ProcessOpsDeps = {}): Hono {
  const routes = new Hono();
  const auth = deps.operatorStore
    ? operatorAuth(deps.operatorStore)
    : lazyOperatorAuth(() => pickOperatorStores(getDatabase()));
  const journal = (): JournalPort =>
    deps.journal ?? (getDatabase().processJournal as JournalPort);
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
      if (!ID_RE.test(id)) {
        return errorResponse(
          c,
          404,
          ErrorCodes.REQUEST_NOT_FOUND,
          "process instance not found",
        );
      }
      const view = await getProcess(id, {
        journal: journal(),
        resolveWorkflow: getDefinition,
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
      const def = getDefinition(p.workflowId, p.version);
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
  return routes;
}
