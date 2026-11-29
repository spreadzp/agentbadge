/**
 * EPIC-260 / SLICE-260-5 — task economics routes:
 *
 *   POST /admin/process-demo/tasks/:id/estimate    money estimate —
 *         insert-only, versioned; v>1 requires a reason (G26)
 *   GET  /admin/process-demo/tasks/:id/estimates   version history
 *   GET  /admin/process-demo/tasks/:id/economics   TaskEconomics
 *         projection — payment/resource/performance side by side,
 *         never merged (D-260-16)
 *
 * Operator-credentialed like every process-demo admin route.
 */
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { taskEstimateInputSchema } from "../../lib/process-demo/economics-contracts";
import {
  getTaskEstimates,
  setTaskEstimate,
  taskEconomics,
} from "../../lib/process-demo/economics";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

async function actorOf(c: Context, ctx: RouteCtx) {
  const actor = principalId(c);
  if (actor instanceof Response) return actor;
  const raw = await readBody(c);
  const opf = rejectOperatorField(raw);
  if (opf) return ctx.badBody(c, "self-declared operator field rejected");
  return { actor, raw };
}

export function registerEconomicsRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/tasks/:id/estimate`,
    describeRoute({
      ...TAG,
      summary: "Set task money estimate",
      description:
        "Insert-only, versioned (D-260-15): v1 seeds the funding " +
        "defaults and the included rework budget; a revision needs a " +
        "reason and lands as a NEW version — history never rewrites.",
      requestBody: jsonBody(taskEstimateInputSchema),
      responses: {
        200: {
          description: "Estimate version recorded",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / missing reason" },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = taskEstimateInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid estimate input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const estimate = await setTaskEstimate(
          c.req.param("id"),
          b.data,
          ctx.domain(),
          a.actor,
        );
        return c.json({ ok: true, estimate });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/tasks/:id/estimates`,
    describeRoute({
      ...TAG,
      summary: "Task estimate version history",
      responses: {
        200: {
          description: "Estimates",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      try {
        const out = await getTaskEstimates(c.req.param("id"), ctx.domain());
        return c.json({ ok: true, ...out });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/tasks/:id/economics`,
    describeRoute({
      ...TAG,
      summary: "Task economics projection",
      description:
        "The three economies side by side (D-260-16): payment " +
        "(estimated/escrowed/settled/refunded/actualPaid/delta), " +
        "resource (per-execution token estimate vs usage + budget " +
        "signal), performance (rework rounds vs included). " +
        "actualPaid derives ONLY from confirmed payments.",
      responses: {
        200: {
          description: "Economics projection",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
      },
    }),
    async (c) => {
      try {
        const out = await taskEconomics(c.req.param("id"), ctx.domain());
        return c.json({ ok: true, ...out });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
