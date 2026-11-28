/**
 * EPIC-260 / SLICE-260-1 — process-demo task routes:
 *   POST /admin/process-demo/tasks         create task (OPEN)
 *   GET  /admin/process-demo/tasks         list tasks
 *   GET  /admin/process-demo/tasks/:id     task + assignments + executions
 */
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { errorResponse } from "../../lib/error-response";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { demoTaskCreateInputSchema } from "../../lib/process-demo/contracts";
import { createDemoTask } from "../../lib/process-demo/service";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

export function registerTaskRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/tasks`,
    describeRoute({
      ...TAG,
      summary: "Create a process-demo task",
      requestBody: jsonBody(demoTaskCreateInputSchema),
      responses: {
        200: {
          description: "Task created (OPEN)",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = demoTaskCreateInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid task: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const task = await createDemoTask(b.data, ctx.domain(), actor);
        return c.json({ ok: true, task });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/tasks`,
    describeRoute({
      ...TAG,
      summary: "List process-demo tasks",
      responses: {
        200: {
          description: "Tasks",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const tasks = await ctx.getDb().processDemo.tasks.list({
        projectId: c.req.query("projectId") ?? undefined,
        status: c.req.query("status") ?? undefined,
      });
      return c.json({ ok: true, tasks });
    },
  );

  r.get(
    `${BASE}/tasks/:id`,
    describeRoute({
      ...TAG,
      summary: "One task with its assignments + executions",
      responses: {
        200: {
          description: "Task",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
      },
    }),
    async (c) => {
      const id = c.req.param("id");
      const pd = ctx.getDb().processDemo;
      const task = await pd.tasks.getById(id);
      if (!task) {
        return errorResponse(c, 404, "RESOURCE_NOT_FOUND", "task not found");
      }
      const [assignments, executions] = await Promise.all([
        pd.assignments.listByTask(id),
        pd.executions.listByTask(id),
      ]);
      return c.json({ ok: true, task, assignments, executions });
    },
  );
}
