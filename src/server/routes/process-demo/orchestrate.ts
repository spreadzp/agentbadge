/**
 * EPIC-260 / SLICE-260-3 — orchestration routes:
 *
 *   POST /admin/process-demo/executions/:id/launch        provider start
 *   POST /admin/process-demo/executions/:id/rework        CHANGES_REQUESTED
 *                                                        → new iteration
 *   GET  /admin/process-demo/executions/:id/orchestration sessions +
 *                                                        detected artifact
 *   POST /admin/process-demo/orchestrate/sweep            deadline policy →
 *                                                        typed failures
 *
 * All operator-credentialed. The provider session is the agent's
 * CLAIM; `detected` is collector evidence (agent-reported ≠ fact,
 * D-260-20.4).
 */
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import {
  launchExecutionInputSchema,
  reworkExecutionInputSchema,
  sweepInputSchema,
} from "../../lib/process-demo/orchestrate-contracts";
import {
  detectSubmission,
  launchExecution,
} from "../../lib/process-demo/orchestrate";
import { reworkExecution } from "../../lib/process-demo/rework";
import { sweepExecutions } from "../../lib/process-demo/sweep";
import { errorResponse } from "../../lib/error-response";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

async function actorOf(c: Context, ctx: RouteCtx) {
  const actor = principalId(c);
  if (actor instanceof Response) return actor;
  const raw = await readBody(c);
  const opf = rejectOperatorField(raw);
  if (opf) return ctx.badBody(c, "self-declared operator field rejected");
  return { actor, raw };
}

export function registerOrchestrateRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/executions/:id/launch`,
    describeRoute({
      ...TAG,
      summary: "Launch an execution on its provider",
      description:
        "ASSIGNED → provider.start(TaskSpec{branch:pd/<execId>, " +
        "instructions, allowedActions}) → session row + RUNNING. " +
        "Provider start failure → AGENT_NOT_STARTED (typed terminal, " +
        "D-260-13); unconfigured provider → PROVIDER_UNCONFIGURED " +
        "(retryable — no state change).",
      requestBody: jsonBody(launchExecutionInputSchema),
      responses: {
        200: {
          description: "Launched or typed-failed",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: { description: "Not ASSIGNED / raced" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = launchExecutionInputSchema.safeParse(a.raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid launch input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await launchExecution(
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

  r.post(
    `${BASE}/executions/:id/rework`,
    describeRoute({
      ...TAG,
      summary: "Rework after CHANGES_REQUESTED",
      description:
        "REVIEW → new provider session (reworkContext carries the " +
        "prior pinned snapshot) → RUNNING with a bumped iteration. " +
        "Same execution — never a new hop, never a new payout.",
      requestBody: jsonBody(reworkExecutionInputSchema),
      responses: {
        200: {
          description: "Rework launched",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: { description: "Not REVIEW / raced" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = reworkExecutionInputSchema.safeParse(a.raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid rework input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await reworkExecution(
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
    `${BASE}/executions/:id/orchestration`,
    describeRoute({
      ...TAG,
      summary: "Orchestration status",
      description:
        "Provider sessions (agent claim) + the collector-detected " +
        "deliverable (fact). A claimed PR with no bound evidence " +
        "shows claim≠fact honestly.",
      responses: {
        200: {
          description: "Orchestration status",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      try {
        const deps = ctx.domain();
        const exec = await deps.stores.executions.getById(c.req.param("id"));
        if (!exec) {
          return errorResponse(
            c,
            404,
            "RESOURCE_NOT_FOUND",
            "execution not found",
          );
        }
        const sessions = await deps.stores.sessions.listByExecution(exec.id);
        const detected = await detectSubmission(exec, deps);
        return c.json({ ok: true, execution: exec, sessions, detected });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.post(
    `${BASE}/orchestrate/sweep`,
    describeRoute({
      ...TAG,
      summary: "Run the timeout sweep",
      description:
        "Deadline policy per state → typed failure terminals " +
        "(AGENT_NOT_STARTED/AGENT_STALLED/SUBMISSION_MISSING/" +
        "CI_STALLED/REVIEW_INCOMPLETE). Provider-unreachable " +
        "executions are skipped, never failed for provider downtime.",
      requestBody: jsonBody(sweepInputSchema),
      responses: {
        200: {
          description: "Sweep result",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = sweepInputSchema.safeParse(a.raw ?? {});
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid sweep input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await sweepExecutions(
          ctx.domain(),
          a.actor,
          b.data.timeouts,
        );
        return c.json({ ok: true, ...result });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
