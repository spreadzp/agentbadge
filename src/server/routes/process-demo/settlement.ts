/**
 * EPIC-260 / SLICE-260-4 — settlement routes:
 *
 *   POST /admin/process-demo/tasks/:id/fund      per-role TaskEscrow
 *         deposits — one obligation per payable participant (verifier
 *         is never payable, D-260-12)
 *   POST /admin/process-demo/tasks/:id/settle    release per obligation
 *         — gated on the obligation's condition from execution state
 *   POST /admin/process-demo/tasks/:id/reconcile re-read chain facts
 *         (hold + receipts) → derived public statuses
 *   POST /admin/process-demo/tasks/:id/reclaim   poster-side refund via
 *         the contract lifecycle — blocked once approved (VULN-1)
 *   GET  /admin/process-demo/tasks/:id/settlement obligations + receipts
 *
 * Operator-credentialed; the escrow seam unconfigured answers
 * ESCROW_UNCONFIGURED (503), never a fake.
 */
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { z } from "zod";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import { fundTaskInputSchema } from "../../lib/process-demo/settlement-contracts";
import { fundTask } from "../../lib/process-demo/settlement";
import { settleTask } from "../../lib/process-demo/settlement-settle";
import {
  reclaimObligation,
  reconcileTask,
} from "../../lib/process-demo/settlement-chain";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

const reclaimInputSchema = z.object({
  role: z.enum(["coder", "reviewer"]),
});

async function actorOf(c: Context, ctx: RouteCtx) {
  const actor = principalId(c);
  if (actor instanceof Response) return actor;
  const raw = await readBody(c);
  const opf = rejectOperatorField(raw);
  if (opf) return ctx.badBody(c, "self-declared operator field rejected");
  return { actor, raw };
}

export function registerSettlementRoutes(r: Hono, ctx: RouteCtx): void {
  r.post(
    `${BASE}/tasks/:id/fund`,
    describeRoute({
      ...TAG,
      summary: "Fund task obligations",
      description:
        "Creates one escrow obligation per payable role and deposits " +
        "into TaskEscrow under a deterministic bytes32 slot — a " +
        "retried fund hits the SAME slot, never a second escrow. The " +
        "recipient is the execution's bound wallet snapshot.",
      requestBody: jsonBody(fundTaskInputSchema),
      responses: {
        200: {
          description: "Obligations funded",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / no such role execution" },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
        409: { description: "Obligation terms conflict / no wallet" },
        503: { description: "Escrow unconfigured" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = fundTaskInputSchema.safeParse(a.raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid fund input: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const result = await fundTask(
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
    `${BASE}/tasks/:id/settle`,
    describeRoute({
      ...TAG,
      summary: "Settle task obligations",
      description:
        "approveRelease → release per obligation whose condition is " +
        "met NOW (coder: task accepted; reviewer: review assignment " +
        "concluded). Unmet conditions report CONDITION_NOT_MET and " +
        "write nothing. CONFIRMED/RECLAIMED replay idempotently.",
      requestBody: jsonBody(z.object({}).passthrough()),
      responses: {
        200: {
          description: "Per-obligation results",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
        409: { description: "No obligations / escrow not funded" },
        503: { description: "Escrow unconfigured" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      try {
        const result = await settleTask(
          c.req.param("id"),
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
    `${BASE}/tasks/:id/reconcile`,
    describeRoute({
      ...TAG,
      summary: "Reconcile settlement state",
      description:
        "Re-reads on-chain facts (holds + tx receipts) and re-derives " +
        "every obligation's public status. RPC-down surfaces as " +
        "UNVERIFIED, chain/ledger divergence as INCONSISTENT — never " +
        "silently repaired.",
      requestBody: jsonBody(z.object({}).passthrough()),
      responses: {
        200: {
          description: "Derived statuses",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
        404: { description: "Task not found" },
        503: { description: "Escrow unconfigured" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      try {
        const result = await reconcileTask(c.req.param("id"), ctx.domain());
        return c.json({ ok: true, ...result });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.post(
    `${BASE}/tasks/:id/reclaim`,
    describeRoute({
      ...TAG,
      summary: "Reclaim an obligation",
      description:
        "Poster-side refund through the TaskEscrow lifecycle — the " +
        "only refund path in v1. Held+unapproved only: once release " +
        "is poster-approved the contract blocks reclaim permanently " +
        "(VULN-1); the same rule is surfaced here first.",
      requestBody: jsonBody(reclaimInputSchema),
      responses: {
        200: {
          description: "Reclaimed",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad role" },
        401: { description: "Unauthorized" },
        404: { description: "Obligation not found" },
        409: { description: "Approved/released — reclaim blocked" },
        503: { description: "Escrow unconfigured" },
      },
    }),
    async (c) => {
      const a = await actorOf(c, ctx);
      if (a instanceof Response) return a;
      const b = reclaimInputSchema.safeParse(a.raw);
      if (!b.success) {
        return ctx.badBody(c, "role must be coder|reviewer");
      }
      try {
        const obligation = await reclaimObligation(
          c.req.param("id"),
          b.data.role,
          ctx.domain(),
        );
        return c.json({ ok: true, obligation });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/tasks/:id/settlement`,
    describeRoute({
      ...TAG,
      summary: "Settlement status",
      description:
        "Obligations (matrix-derived statuses, tx hashes, escrow " +
        "state) + their recorded receipts — the verification surface.",
      responses: {
        200: {
          description: "Settlement detail",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      try {
        const deps = ctx.domain();
        const taskId = c.req.param("id");
        const obligations = await deps.stores.obligations.listByTask(
          taskId,
        );
        const receipts = (
          await Promise.all(
            obligations.map((o) =>
              deps.stores.receipts.listByObligation(o.id),
            ),
          )
        ).flat();
        return c.json({ ok: true, taskId, obligations, receipts });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );
}
