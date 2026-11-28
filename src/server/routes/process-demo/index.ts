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
 *   POST /admin/process-demo/repositories[+status]    GH allowlist
 *   POST /admin/process-demo/executions/:id/submissions pin snapshot
 *   GET  …/executions/:id/{submissions,evidence}      revisions+evidence
 *   GET  …/tasks/:id/{submissions,evidence}           task rollup reads
 *   GET  /admin/process-demo/github/deliveries        delivery audit
 *   POST …/executions/:id/{launch,rework}             S3 orchestration
 *   GET  …/executions/:id/orchestration               sessions + detected
 *   POST /admin/process-demo/orchestrate/sweep        deadline → typed
 *                                                       failure terminals
 *   POST …/executions/:id/verdict                     S4 three-factor
 *   GET  …/executions/:id/verdicts                    acceptance verdicts
 *   POST …/tasks/:id/{fund,settle,reconcile,reclaim}  S4 escrow lifecycle
 *   GET  …/tasks/:id/settlement                       obligations+receipts
 *   POST …/tasks/:id/estimate + GET /estimates        S5 money estimate
 *   GET  …/tasks/:id/economics                        S5 projection
 *                                                       (3 economies)
 *   POST|GET …/executions/:id/{estimate,estimates}    S5 slice estimate
 *   POST|GET …/executions/:id/usage                   S5 token metering
 *   POST …/executions/:id/overrun                     S5 classification
 *   GET  …/demo/reconcile                             S6 projection audit
 *                                                       (G23/G24)
 *   POST /webhooks/github                             GH intake — auth
 *                                                       is the HMAC
 *                                                       signature, NOT
 *                                                       operatorAuth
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
import { registerDemoRoutes } from "./demo";
import { registerTaskRoutes } from "./tasks";
import { registerExecutionRoutes } from "./executions";
import { registerGithubRoutes } from "./github";
import { registerAcceptanceRoutes } from "./acceptance";
import { registerEconomicsRoutes } from "./economics";
import { registerMeteringRoutes } from "./metering";
import { registerOrchestrateRoutes } from "./orchestrate";
import { registerSettlementRoutes } from "./settlement";
import { registerSubmissionRoutes } from "./submissions";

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
  registerGithubRoutes(r, ctx);
  registerSubmissionRoutes(r, ctx);
  registerOrchestrateRoutes(r, ctx);
  registerAcceptanceRoutes(r, ctx);
  registerSettlementRoutes(r, ctx);
  registerEconomicsRoutes(r, ctx);
  registerMeteringRoutes(r, ctx);
  registerDemoRoutes(r, ctx);
  return r;
}
