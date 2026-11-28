/**
 * EPIC-260 / SLICE-260-5 — execution metering routes:
 *
 *   POST /admin/process-demo/executions/:id/estimate   slice estimate
 *         (tokens + reward); v>1 = operator budget approval (G40)
 *   GET  /admin/process-demo/executions/:id/estimates  version history
 *   POST /admin/process-demo/executions/:id/usage      append-only
 *         usage fact (idempotent on operationId) → totals + signal
 *   GET  /admin/process-demo/executions/:id/usage      rows + totals +
 *         signal + budget events + latest overrun classification
 *   POST /admin/process-demo/executions/:id/overrun    classify WHY
 *         actual usage exceeded estimate (reference vocabulary)
 *
 * Operator-credentialed like every process-demo admin route.
 */
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import {
  overrunInputSchema,
  sliceEstimateInputSchema,
  usageInputSchema,
} from "../../lib/process-demo/economics-contracts";
import {
  getSliceEstimates,
  setSliceEstimate,
} from "../../lib/process-demo/economics";
import {
  classifyOverrun,
  executionUsage,
  recordUsage,
} from "../../lib/process-demo/metering";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

async function actorOf(c: Context, ctx: RouteCtx) {
  const actor = principalId(c);
  if (actor instanceof Response) return actor;
  const raw = await readBody(c);
  const opf = rejectOperatorField(raw);
  if (opf) return ctx.badBody(c, "self-declared operator field rejected");
  return { actor, raw };
}

export function registerMeteringRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/executions/:id/estimate`,
    describeRoute({
      ...TAG,
      summary: "Set execution slice estimate",
      description:
        "Token-level estimate for the work slice (r6): " +
        "complexityEstimate / roleRequirement / estimatedInput+" +
        "OutputTokens / reward stay separate fields. A revision needs " +
        "a reason — it IS the operator extra-budget approval (G40).",
      requestBody: jsonBody(sliceEstimateInputSchema),
      responses: {
        200: {
          description: "Estimate version recorded",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / missing reason" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = sliceEstimateInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid slice estimate: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const estimate = await setSliceEstimate(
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
    `${BASE}/executions/:id/estimates`,
    describeRoute({
      ...TAG,
      summary: "Slice estimate version history",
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
        const out = await getSliceEstimates(
          c.req.param("id"),
          ctx.domain(),
        );
        return c.json({ ok: true, ...out });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.post(
    `${BASE}/executions/:id/usage`,
    describeRoute({
      ...TAG,
      summary: "Record execution token usage",
      description:
        "Append-only usage fact (G35/G36 — token categories never " +
        "collapse; source: agent_reported|provider_reported|verified). " +
        "Idempotent on operationId. Response carries the recomputed " +
        "totals + budget signal; first-time band crossings land as " +
        "budget events.",
      requestBody: jsonBody(usageInputSchema),
      responses: {
        200: {
          description: "Usage recorded (+ totals/signal)",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = usageInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid usage input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await recordUsage(
          c.req.param("id"),
          b.data,
          ctx.domain(),
          a.actor,
        );
        return c.json({ ok: true, ...result });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/executions/:id/usage`,
    describeRoute({
      ...TAG,
      summary: "Execution usage + budget view",
      responses: {
        200: {
          description: "Usage view",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      try {
        const out = await executionUsage(c.req.param("id"), ctx.domain());
        return c.json({ ok: true, ...out });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.post(
    `${BASE}/executions/:id/overrun`,
    describeRoute({
      ...TAG,
      summary: "Classify token overrun",
      description:
        "Operator verdict on WHY usage exceeded the estimate " +
        "(estimation_error|context_overhead|inefficient_execution|" +
        "model_limitation|scope_change|rework). Append-only — " +
        "re-classification adds a row. Rejected when no overrun " +
        "exists. Never auto-penalizes, never auto-pays (G39/G40).",
      requestBody: jsonBody(overrunInputSchema),
      responses: {
        200: {
          description: "Classification recorded",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / no overrun exists" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = overrunInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid overrun input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const classification = await classifyOverrun(
          c.req.param("id"),
          b.data,
          ctx.domain(),
          a.actor,
        );
        return c.json({ ok: true, classification });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
