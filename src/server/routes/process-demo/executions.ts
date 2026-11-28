/**
 * EPIC-260 / SLICE-260-1 — process-demo assignment + execution routes:
 *   POST /admin/process-demo/assignments                assign (atomic
 *                                                        assignment+binding)
 *   GET  /admin/process-demo/executions/:id             execution + binding
 *   POST /admin/process-demo/executions/:id/transition  state machine move
 *   POST /admin/process-demo/executions/:id/recipient   audited rebind
 *                                                       (D-260-20.2)
 */
import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { errorResponse } from "../../lib/error-response";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import {
  assignmentCreateInputSchema,
  executionTransitionInputSchema,
  recipientRebindInputSchema,
} from "../../lib/process-demo/contracts";
import { createAssignment, transitionExecution } from "../../lib/process-demo/lifecycle";
import { rebindPayoutRecipient } from "../../lib/process-demo/rebind";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

export function registerExecutionRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/assignments`,
    describeRoute({
      ...TAG,
      summary: "Assign task↔agent+role — mints the execution binding",
      description:
        "Atomic: ACTIVE assignment + ASSIGNED execution with the " +
        "identity snapshot (D-260-6). Enforces role independence " +
        "(D-260-11): one ACTIVE per (task,role); the same agent may " +
        "never hold two roles on one task. `idempotencyKey` replays " +
        "return the original pair (D-260-13).",
      requestBody: jsonBody(assignmentCreateInputSchema),
      responses: {
        200: {
          description: "Assignment + execution",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        403: { description: "Agent unregistered / inactive" },
        404: { description: "Task not found" },
        409: { description: "Role occupied / role conflict / idempotency" },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = assignmentCreateInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid assignment: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const res = await createAssignment(b.data, ctx.domain(), actor);
        return c.json({ ok: true, ...res });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/executions/:id`,
    describeRoute({
      ...TAG,
      summary: "Execution binding by execution_id (D-260-6 AC)",
      description:
        "The pre-start binding snapshot: taskId, assignmentId, agentId, " +
        "role, provider, runtime, githubIdentity, assignedWallet, " +
        "createdAt — plus live state/stamps.",
      responses: {
        200: {
          description: "Execution binding",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
      },
    }),
    async (c) => {
      const execution = await ctx.getDb().processDemo.executions.getById(
        c.req.param("id"),
      );
      if (!execution) {
        return errorResponse(
          c,
          404,
          "RESOURCE_NOT_FOUND",
          "execution not found",
        );
      }
      return c.json({ ok: true, execution });
    },
  );

  r.post(
    `${BASE}/executions/:id/transition`,
    describeRoute({
      ...TAG,
      summary: "Move an execution through the state machine",
      description:
        "Legality per EXECUTION_TRANSITIONS (D-260-13 — typed failure " +
        "terminals, no generic FAILED). CAS-guarded; concurrent moves " +
        "answer 409. Task status rolls up automatically.",
      requestBody: jsonBody(executionTransitionInputSchema),
      responses: {
        200: {
          description: "Execution transitioned",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: { description: "Illegal transition / concurrent move" },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = executionTransitionInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid transition: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const execution = await transitionExecution(
          c.req.param("id"),
          b.data.to,
          ctx.domain(),
          actor,
          b.data.reason ?? null,
        );
        return c.json({ ok: true, execution });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.post(
    `${BASE}/executions/:id/recipient`,
    describeRoute({
      ...TAG,
      summary: "Audited payout-recipient rebind (D-260-20.2)",
      description:
        "The ONLY path that changes assignedWallet: an append-only " +
        "AdminAction (REBIND_RECIPIENT) is written BEFORE the CAS " +
        "rebind lands stamped with that audit id. Terminal executions " +
        "refuse — a sealed binding is history. Response carries " +
        "recipientChangeAuditId.",
      requestBody: jsonBody(recipientRebindInputSchema),
      responses: {
        200: {
          description: "Recipient rebound + audit ref",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / same wallet / operator field" },
        401: { description: "Unauthorized" },
        404: { description: "Execution not found" },
        409: { description: "Recipient sealed / concurrent change" },
        503: { description: "Audit surface unavailable" },
      },
    }),
    async (c) => {
      const actor = principalId(c);
      if (actor instanceof Response) return actor;
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = recipientRebindInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid rebind: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const execution = await rebindPayoutRecipient(
          c.req.param("id"),
          b.data.newWallet,
          b.data.reason,
          ctx.domain(),
          actor,
          actor,
        );
        return c.json({ ok: true, execution });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
