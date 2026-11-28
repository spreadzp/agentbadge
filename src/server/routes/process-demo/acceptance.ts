/**
 * EPIC-260 / SLICE-260-4 — acceptance routes:
 *
 *   POST /admin/process-demo/executions/:id/verdict   three-factor
 *         verdict on the LATEST pinned snapshot (reviewer evidence +
 *         CI@headSha + independent verifier) → ACCEPTED | REJECTED |
 *         HOLD. Verdicts are insert-only; a decided verdict replays
 *         idempotently, never rewrites (D-260-8).
 *   GET  /admin/process-demo/executions/:id/verdicts  verdict history
 *         for the execution (per-snapshot rows).
 *
 * Operator-credentialed like every process-demo admin route.
 */
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { submitVerdictInputSchema } from "../../lib/process-demo/settlement-contracts";
import { submitVerdict } from "../../lib/process-demo/acceptance";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

async function actorOf(c: Context, ctx: RouteCtx) {
  const actor = principalId(c);
  if (actor instanceof Response) return actor;
  const raw = await readBody(c);
  const opf = rejectOperatorField(raw);
  if (opf) return ctx.badBody(c, "self-declared operator field rejected");
  return { actor, raw };
}

export function registerAcceptanceRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/executions/:id/verdict`,
    describeRoute({
      ...TAG,
      summary: "Three-factor acceptance verdict",
      description:
        "Judges the coder execution's LATEST pinned snapshot: " +
        "reviewer evidence (bound, reviewer-authored) + CI on the " +
        "pinned head_sha + the independent verifier seam (O8). " +
        "ACCEPTED/REJECTED transition the execution; reviewer↔CI " +
        "divergence HOLDS — never autopay. A decided verdict on the " +
        "snapshot is immutable: same-key resubmit replays.",
      requestBody: jsonBody(submitVerdictInputSchema),
      responses: {
        200: {
          description: "Verdict recorded",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / not a coder execution" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: { description: "Wrong state / immutable verdict" },
        503: { description: "Verifier seam unconfigured" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = submitVerdictInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid verdict input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await submitVerdict(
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
    `${BASE}/executions/:id/verdicts`,
    describeRoute({
      ...TAG,
      summary: "Verdict history",
      description:
        "All verdict rows on the execution's snapshots — HOLD rows " +
        "may precede a decided verdict; decided rows never rewrite.",
      responses: {
        200: {
          description: "Verdicts",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      try {
        const deps = ctx.domain();
        const execId = c.req.param("id");
        const snapshots =
          await deps.stores.snapshots.listByExecution(execId);
        if (snapshots.length === 0) {
          return c.json({ ok: true, executionId: execId, verdicts: [] });
        }
        const lists = await Promise.all(
          snapshots.map((s) => deps.stores.verdicts.listBySnapshot(s.id)),
        );
        return c.json({
          ok: true,
          executionId: execId,
          verdicts: lists.flat(),
        });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
