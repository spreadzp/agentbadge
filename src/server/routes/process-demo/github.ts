/**
 * EPIC-260 / SLICE-260-2 — process-demo GitHub surface:
 *
 *   POST /admin/process-demo/repositories            allowlist add
 *                                                     (upsert by repo id)
 *   GET  /admin/process-demo/repositories            allowlist
 *   POST /admin/process-demo/repositories/:id/status enable/disable
 *   GET  /admin/process-demo/github/deliveries       delivery audit log
 *   POST /webhooks/github                            collector intake —
 *
 * The intake is OUTSIDE /admin: operatorAuth does not run on it —
 * authenticity IS the X-Hub-Signature-256 HMAC over raw bytes.
 * Unconfigured secret → 503 (honest surface-absent), bad signature →
 * 401, repo outside the allowlist → recorded `repo_not_allowed`,
 * redelivery → no-op (D-260-13/G30).
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { principalId } from "../../middleware/operatorAuth";
import { readBody, rejectOperatorField } from "../finops/helpers";
import { jsonBody } from "../commerce/schemas";
import {
  repoStatusInputSchema,
  repoUpsertInputSchema,
} from "../../lib/process-demo/evidence-contracts";
import { ingestGitHubWebhook } from "../../lib/process-demo/github/collector";
import {
  GH_DELIVERY_HEADER,
  GH_EVENT_HEADER,
  GH_SIGNATURE_HEADER,
} from "../../lib/process-demo/github/sign";
import { BASE, rowSchema, TAG, type RouteCtx } from "./ctx";

/** GH deliveries can be large (push with many commits) — 1 MiB is
 *  generous; the byte-counting reader never trusts Content-Length. */
const WEBHOOK_MAX_BYTES = 1024 * 1024;

async function readBodyCapped(c: Context): Promise<string | null> {
  const stream = c.req.raw.body;
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > WEBHOOK_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    buf.set(ch, off);
    off += ch.byteLength;
  }
  return new TextDecoder().decode(buf);
}

export function registerGithubRoutes(r: Hono, ctx: RouteCtx): void {
  // ─── repo allowlist ────────────────────────────────────────────
  r.post(
    `${BASE}/repositories`,
    describeRoute({
      ...TAG,
      summary: "Allowlist a demo GitHub repository",
      description:
        "Upsert by repositoryId (numeric GH id — survives renames). " +
        "Only allowlisted repos produce evidence; arbitrary repos " +
        "reject at intake (D-260-20.3). Re-registering never " +
        "re-activates a disabled repo.",
      requestBody: jsonBody(repoUpsertInputSchema),
      responses: {
        200: {
          description: "Repository allowlisted",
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
      const b = repoUpsertInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid repository: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      try {
        const repository = await ctx
          .getDb()
          .processDemo.repositories.upsert({
            id: randomUUID(),
            repositoryId: b.data.repositoryId,
            owner: b.data.owner,
            name: b.data.name,
            fullName: `${b.data.owner}/${b.data.name}`,
            defaultBranch: b.data.defaultBranch ?? null,
            status: "active",
            addedBy: actor,
            payload: (b.data.payload ?? {}) as never,
          });
        return c.json({ ok: true, repository });
      } catch (err) {
        return ctx.fail(c, err);
      }
    },
  );

  r.get(
    `${BASE}/repositories`,
    describeRoute({
      ...TAG,
      summary: "List the demo-repo allowlist",
      responses: {
        200: {
          description: "Allowlisted repositories",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const repositories = await ctx.getDb().processDemo.repositories.list();
      return c.json({ ok: true, repositories });
    },
  );

  r.post(
    `${BASE}/repositories/:repositoryId/status`,
    describeRoute({
      ...TAG,
      summary: "Enable/disable an allowlisted repository",
      description:
        "CAS-guarded flip active↔disabled. Disabled repos keep " +
        "their evidence history but accept no new deliveries.",
      requestBody: jsonBody(repoStatusInputSchema),
      responses: {
        200: {
          description: "Status applied",
          content: { "application/json": { schema: rowSchema() } },
        },
        400: { description: "Bad body / operator field sent" },
        401: { description: "Unauthorized" },
        404: { description: "Repository not found" },
      },
    }),
    async (c) => {
      const raw = await readBody(c);
      const opf = rejectOperatorField(raw);
      if (opf) return ctx.badBody(c, "self-declared operator field rejected");
      const b = repoStatusInputSchema.safeParse(raw);
      if (!b.success) {
        return ctx.badBody(
          c,
          `invalid status: ${b.error.issues[0]?.message ?? "schema mismatch"}`,
        );
      }
      const repoId = Number(c.req.param("repositoryId"));
      if (!Number.isSafeInteger(repoId) || repoId <= 0) {
        return ctx.badBody(c, "repositoryId must be a positive integer");
      }
      const store = ctx.getDb().processDemo.repositories;
      const repo = await store.getByRepositoryId(repoId);
      if (!repo) {
        return ctx.fail(
          c,
          Object.assign(new Error("repository not found"), {
            code: "RESOURCE_NOT_FOUND",
            status: 404,
          }),
        );
      }
      const updated =
        repo.status === b.data.status
          ? repo
          : await store.applyStatus(repo.id, repo.status, b.data.status);
      if (!updated) {
        // CAS lost — the status moved under us; report it, don't
        // echo the stale row as if the flip landed.
        return ctx.fail(
          c,
          Object.assign(new Error("repository status raced — re-read"), {
            code: "RESOURCE_CONFLICT",
            status: 409,
          }),
        );
      }
      return c.json({ ok: true, repository: updated });
    },
  );

  // ─── delivery audit log ────────────────────────────────────────
  r.get(
    `${BASE}/github/deliveries`,
    describeRoute({
      ...TAG,
      summary: "Webhook delivery audit log",
      description:
        "One row per X-GitHub-Delivery: event, outcome " +
        "(recorded|duplicate|repo_not_allowed|ignored_unsupported|" +
        "error), signatureOk, payloadHash, timestamps. Raw payload " +
        "stays in the row — untrusted forensics, never instructions.",
      responses: {
        200: {
          description: "Deliveries",
          content: { "application/json": { schema: rowSchema() } },
        },
        401: { description: "Unauthorized" },
      },
    }),
    async (c) => {
      const limit = Number(c.req.query("limit") ?? "100");
      const deliveries = await ctx.getDb().processDemo.deliveries.list({
        limit: Number.isFinite(limit) ? Math.min(limit, 500) : 100,
      });
      return c.json({ ok: true, deliveries });
    },
  );

  // ─── collector intake — auth = GH signature, NOT operatorAuth ──
  r.post("/webhooks/github", async (c) => {
    const rawBody = await readBodyCapped(c);
    if (rawBody === null) {
      return c.json({ ok: false, error: "body over 1 MiB cap" }, 413);
    }
    const result = await ingestGitHubWebhook(
      {
        deliveryId: c.req.header(GH_DELIVERY_HEADER) ?? "",
        event: c.req.header(GH_EVENT_HEADER) ?? "",
        signatureHeader: c.req.header(GH_SIGNATURE_HEADER),
        rawBody,
      },
      { ...ctx.domain(), webhookSecret: ctx.webhookSecret() },
    );
    if (!result.ok) {
      return c.json(
        { ok: false, code: result.code, error: result.message },
        result.status,
      );
    }
    return c.json(result, 200);
  });
}
