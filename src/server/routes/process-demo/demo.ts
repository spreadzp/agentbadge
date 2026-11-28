/**
 * EPIC-260 / SLICE-260-6 — demo reconcile (operator surface):
 *
 *   GET /admin/process-demo/demo/reconcile
 *
 * Re-derives the public aggregates from raw task-level rows (path B)
 * and compares them to the served projection (path A) — every check
 * lands in the report, drift included. This IS the G23/G24 audit:
 * the read model is only as honest as this endpoint says it is.
 */
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { reconcileDemo } from "../../lib/process-demo/read-model-agg";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

export function registerDemoRoutes(r: Hono, ctx: RouteCtx): void {
  r.get(
    `${BASE}/demo/reconcile`,
    describeRoute({
      ...TAG,
      summary: "Reconcile public projection vs task-level records",
      description:
        "Path-B re-derivation: project totals from latest estimates " +
        "and raw obligation statuses (G23), per-agent settled from " +
        "CONFIRMED obligations on bound executions (G24). Every " +
        "check reported — drift is data, never a silent repair.",
      responses: {
        200: {
          description: "Reconcile report (ok + checks[])",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      try {
        const report = await reconcileDemo(ctx.domain());
        return c.json(report);
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
