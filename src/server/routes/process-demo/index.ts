/**
 * EPIC-260 / SLICE-260-1 — Process Demo operator API.
 *
 *   POST /admin/process-demo/agents                     register demo profile
 *   GET  /admin/process-demo/agents[ /:agentId ]        demo agents
 *   POST /admin/process-demo/tasks                      create task
 *   GET  /admin/process-demo/tasks[ /:id ]              tasks (+children)
 *   POST /admin/process-demo/assignments                assign (atomic
 *                                                        assignment+binding)
 *   GET  /admin/process-demo/executions/:id             execution + binding
 *   POST /admin/process-demo/executions/:id/transition  state machine move
 *   POST /admin/process-demo/executions/:id/recipient   audited rebind
 *                                                       (D-260-20.2)
 *
 * Mounted under `/admin/` → no-store cache headers for free, and the
 * capability gate's verb fallback scopes GETs `read`, writes `workflow`.
 * Every route is operator-credentialed: the actor is the credential
 * principal — a self-declared `operator` body field is a typed 400.
 */
import { Hono } from "hono";

import { getDatabase } from "../../lib/database";
import { pickOperatorStores } from "../../lib/operators";
import { operatorAuth } from "../../middleware/operatorAuth";
import { capabilityGate } from "../../middleware/operator-gate";
import {
  makeRouteCtx,
  BASE,
  type ProcessDemoRouteDeps,
} from "./ctx";
import { registerAgentRoutes } from "./agents";
import { registerTaskRoutes } from "./tasks";
import { registerExecutionRoutes } from "./executions";

export type { ProcessDemoRouteDeps } from "./ctx";

export function createProcessDemoRoutes(
  deps: ProcessDemoRouteDeps = {},
): Hono {
  const r = new Hono();
  const getDb = deps.getDb ?? getDatabase;
  const opStore = deps.operatorStore ?? pickOperatorStores(getDb());

  r.use(`${BASE}/*`, operatorAuth(opStore), capabilityGate());

  const ctx = makeRouteCtx(deps);
  registerAgentRoutes(r, ctx);
  registerTaskRoutes(r, ctx);
  registerExecutionRoutes(r, ctx);
  return r;
}
