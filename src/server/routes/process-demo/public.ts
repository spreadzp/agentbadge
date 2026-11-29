/**
 * EPIC-260 / SLICE-260-6 — Public Demo API (D-260-18, O5):
 *
 *   GET /api/demo/tasks        task cards (three axes each)
 *   GET /api/demo/tasks/:id    full task view + timeline
 *   GET /api/demo/project      project aggregate (G23)
 *   GET /api/demo/agents       provenance cards + earnings (G24)
 *   GET /api/demo/showcase     canonical run — default page payload
 *
 * GET-only surface — no operatorAuth (it IS the public contract);
 * abuse control is the scoped rate limiter, not auth. Every response
 * carries `meta{scope,computedAtMs,pollAfterSeconds}` (polling, NOT
 * SSE — r2) and a strong ETag over the payload: If-None-Match → 304,
 * so a poller transfers bytes only when the projection changed.
 *
 * Whitelist: response bodies are built ONLY from read-model views —
 * every emitted field is declared in read-model-contracts. Operator
 * principals, session refs, payload blobs and key material never
 * serialize.
 */
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { describeRoute } from "hono-openapi";

import { createRateLimiter } from "../../middleware/rate-limit";
import { getDatabase } from "../../lib/database";
import { getAgentRegistrationStore } from "../../lib/agent-registration/store";
import { defaultProviders } from "../../lib/process-demo/providers";
import {
  defaultEscrowAdapter,
  defaultVerifierAdapter,
  defaultVerdictSigner,
} from "../../lib/process-demo/settlement-adapters";
import {
  assembleTaskView,
  buildTaskView,
} from "../../lib/process-demo/read-model";
import {
  buildAgentsView,
  buildProjectView,
  buildShowcaseView,
} from "../../lib/process-demo/read-model-agg";
import { ProcessDemoError } from "../../lib/process-demo/service";
import type { ProcessDemoDeps } from "../../lib/process-demo/service";
import { errorResponse } from "../../lib/error-response";
import { rowSchema, type ProcessDemoRouteDeps } from "./ctx";

export const DEMO_BASE = "/api/demo";
export const DEMO_POLL_AFTER_SECONDS = 5;
const DEMO_ROUTES = [
  `${DEMO_BASE}/tasks`,
  `${DEMO_BASE}/tasks/:id`,
  `${DEMO_BASE}/project`,
  `${DEMO_BASE}/agents`,
  `${DEMO_BASE}/showcase`,
];

export interface ProcessDemoPublicDeps extends ProcessDemoRouteDeps {
  /** Anon polling cap per window per ip (default 60/min). */
  demoRateLimitMax?: number;
  /** Canonical showcase task — prod resolves PD_SHOWCASE_TASK_ID. */
  showcaseTaskId?: string;
}

function domainOf(deps: ProcessDemoPublicDeps): () => ProcessDemoDeps {
  const getDb = deps.getDb ?? getDatabase;
  return () => {
    const db = getDb();
    return {
      stores: db.processDemo,
      finops: db.finops,
      registrations:
        deps.registrations !== undefined
          ? deps.registrations
          : getAgentRegistrationStore(),
      ledger: deps.ledger,
      providers:
        deps.providers !== undefined
          ? deps.providers
          : defaultProviders(process.env),
      escrow:
        deps.escrow !== undefined
          ? deps.escrow
          : defaultEscrowAdapter(process.env),
      verifier:
        deps.verifier !== undefined
          ? deps.verifier
          : defaultVerifierAdapter(process.env),
      verdictSigner:
        deps.verdictSigner !== undefined
          ? deps.verdictSigner
          : defaultVerdictSigner(process.env),
      now: deps.now,
    };
  };
}

/** Strong ETag over the PROJECTION payload (never the envelope —
 *  meta.computedAtMs moves every request; the payload moves only
 *  when the sources do) + 304 revalidation. `c.json`/`c.body` —
 *  NOT a raw Response — so middleware headers (rate-limit triplet)
 *  merge through #preparedHeaders. */
function sendSnapshot(
  c: Context,
  scope: string,
  payload: unknown,
  now: () => number,
): Response {
  const etag = `"pdemo-${createHash("sha256")
    .update(Buffer.from(JSON.stringify(payload ?? {}), "utf8"))
    .digest("hex")
    .slice(0, 24)}"`;
  c.header("etag", etag);
  c.header("cache-control", "public, max-age=0, must-revalidate");
  if (c.req.header("if-none-match") === etag) {
    return c.body(null, 304);
  }
  return c.json({
    meta: {
      scope,
      computedAtMs: now(),
      pollAfterSeconds: DEMO_POLL_AFTER_SECONDS,
    },
    ...((payload ?? {}) as Record<string, unknown>),
  });
}

const fail = (c: Context, err: unknown): Response =>
  err instanceof ProcessDemoError
    ? errorResponse(
        c,
        err.status as never,
        err.code as never,
        err.message,
      )
    : errorResponse(
        c,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "internal error",
      );

export function createProcessDemoPublicRoutes(
  deps: ProcessDemoPublicDeps = {},
): Hono {
  const r = new Hono();
  const domain = domainOf(deps);
  const now = deps.now ?? Date.now;
  const showcaseId = () =>
    deps.showcaseTaskId ?? process.env.PD_SHOWCASE_TASK_ID;

  r.use(
    `${DEMO_BASE}/*`,
    createRateLimiter({
      routes: DEMO_ROUTES,
      max: deps.demoRateLimitMax ?? 60,
      keyBy: "ip",
    }),
  );

  const get = (
    path: string,
    scope: string,
    summary: string,
    produce: (c: Context) => Promise<Record<string, unknown>>,
  ) => {
    r.get(
      `${DEMO_BASE}${path}`,
      describeRoute({
        tags: ["Process Demo Public"],
        summary,
        responses: {
          200: {
            description: "Projection snapshot",
            content: { "application/json": { schema: rowSchema() } },
          },
          304: { description: "Unchanged (If-None-Match)" },
          429: { description: "Rate limited" },
        },
      }),
      async (c) => {
        try {
          return sendSnapshot(c, scope, await produce(c), now);
        } catch (err) {
          return fail(c, err);
        }
      },
    );
  };

  get("/tasks", "tasks", "Demo task cards", async () => {
    const deps = domain();
    const tasks = await deps.stores.atomic(async (s) => {
      // S8/M14: the whole-DB projection stays bounded — the demo
      // corpus is small by design; beyond the cap the card list
      // truncates honestly instead of holding one giant tx open.
      const all = await s.tasks.list({ limit: 200 });
      const out = [];
      for (const t of all) {
        out.push(await assembleTaskView(t, deps, s));
      }
      return out;
    });
    return { tasks };
  });

  get("/tasks/:id", "task", "Demo task view + timeline", async (c) => ({
    task: await buildTaskView(c.req.param("id") ?? "", domain()),
  }));

  get("/project", "project", "Project aggregate", async (c) => ({
    project: await buildProjectView(
      domain(),
      c.req.query("project") ?? undefined,
    ),
  }));

  get("/agents", "agents", "Provenance cards + earnings", async () => ({
    agents: await buildAgentsView(domain()),
  }));

  get(
    "/showcase",
    "showcase",
    "Canonical run — default page",
    async () => ({
      showcase: await buildShowcaseView(domain(), showcaseId()),
    }),
  );

  return r;
}
