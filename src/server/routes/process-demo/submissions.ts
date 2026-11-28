/**
 * EPIC-260 / SLICE-260-2 — process-demo submission + evidence routes:
 *
 *   POST /admin/process-demo/executions/:id/submissions  pin snapshot
 *   GET  /admin/process-demo/executions/:id/submissions  revisions
 *   GET  /admin/process-demo/executions/:id/evidence     bound evidence
 *   GET  /admin/process-demo/tasks/:id/evidence          task evidence
 *   GET  /admin/process-demo/tasks/:id/submissions       task revisions
 *
 * Pinning verifies the claim against collector-observed evidence —
 * a head SHA we never saw is SUBMISSION_UNVERIFIED, never a snapshot
 * (D-260-7/8). Snapshots are immutable: there is no update route.
 */
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { submissionCreateInputSchema } from "../../lib/process-demo/evidence-contracts";
import { pinSubmissionSnapshot } from "../../lib/process-demo/submissions";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

export function registerSubmissionRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/executions/:id/submissions`,
    describeRoute({
      ...TAG,
      summary: "Pin an immutable submission snapshot (D-260-8)",
      description:
        "Pins {task, execution, iteration, pr, head, base, ts} — " +
        "verified against collector-observed PR evidence: the head " +
        "SHA must match the latest seen head or 409 " +
        "SUBMISSION_UNVERIFIED. Same-SHA resubmit is an idempotent " +
        "replay; a new SHA is a new revision. Retro-binds unbound " +
        "PR evidence, transitions RUNNING→SUBMITTED, emits `deliver`.",
      requestBody: jsonBody(submissionCreateInputSchema),
      responses: {
        200: {
          description: "Snapshot pinned (+ execution)",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: {
          description:
            "Wrong state / repo not allowed / head SHA unverified",
        },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = submissionCreateInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid submission: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const res = await pinSubmissionSnapshot(
          c.req.param("id"),
          b.data,
          ctx.domain(),
          actor,
        );
        return c.json({ ok: true, ...res });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/executions/:id/submissions`,
    describeRoute({
      ...TAG,
      summary: "Submission revisions for an execution",
      responses: {
        200: {
          description: "Snapshots",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const snapshots = await ctx
        .getDb()
        .processDemo.snapshots.listByExecution(c.req.param("id"));
      return c.json({ ok: true, snapshots });
    },
  );

  r.get(
    `${BASE}/executions/:id/evidence`,
    describeRoute({
      ...TAG,
      summary: "Evidence bound to an execution",
      description:
        "Normalized GH artifacts carrying the execution binding: " +
        "kind, pr/sha, actorLogin + actorMatch (actor == bound " +
        "githubIdentity — accountability link, D-260-6).",
      responses: {
        200: {
          description: "Evidence rows",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const evidence = await ctx
        .getDb()
        .processDemo.evidence.listByExecution(c.req.param("id"));
      return c.json({ ok: true, evidence });
    },
  );

  r.get(
    `${BASE}/tasks/:id/evidence`,
    describeRoute({
      ...TAG,
      summary: "Evidence bound to a task",
      responses: {
        200: {
          description: "Evidence rows",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const evidence = await ctx
        .getDb()
        .processDemo.evidence.listByTask(c.req.param("id"));
      return c.json({ ok: true, evidence });
    },
  );

  r.get(
    `${BASE}/tasks/:id/submissions`,
    describeRoute({
      ...TAG,
      summary: "Submission revisions across a task's executions",
      responses: {
        200: {
          description: "Snapshots",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const snapshots = await ctx
        .getDb()
        .processDemo.snapshots.listByTask(c.req.param("id"));
      return c.json({ ok: true, snapshots });
    },
  );
}
