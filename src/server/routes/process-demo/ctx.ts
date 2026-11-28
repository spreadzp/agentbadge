/**
 * EPIC-260 / SLICE-260-1 — shared route context for the process-demo
 * admin surface. The route files mount under `/admin/process-demo/*`;
 * ctx.ts owns the dep resolution + typed error mapping they share.
 */
import type { Context } from "hono";
import { resolver } from "hono-openapi";
import z from "zod";

import { getDatabase } from "../../lib/database";
import type { Database } from "@agentbadge/database";
import type { OperatorStore } from "../../lib/operators";
import { getAgentRegistrationStore } from "../../lib/agent-registration/store";
import { errorResponse } from "../../lib/error-response";
import { githubWebhookSecret } from "../../lib/process-demo/github/sign";
import { defaultProviders } from "../../lib/process-demo/providers";
import type { ProcessDemoDeps } from "../../lib/process-demo/service";
import { ProcessDemoError } from "../../lib/process-demo/service";
import type { AgentRegistrationStore } from "../../lib/agent-registration/store";

export const TAG = { tags: ["Process Demo"] };
export const BASE = "/admin/process-demo";

export interface ProcessDemoRouteDeps {
  getDb?: () => Database;
  operatorStore?: OperatorStore;
  /** Platform registration store — prod resolves the published one. */
  registrations?: AgentRegistrationStore | null;
  /** Test seam — prod self-resolves via econLedgerOrNull(). */
  ledger?: ProcessDemoDeps["ledger"];
  /** GitHub webhook secret — prod resolves PD_GITHUB_WEBHOOK_SECRET
   *  via `githubWebhookSecret()` when absent (S2). */
  webhookSecret?: string;
  /** S3 provider adapters — prod resolves env-configured http
   *  providers (PD_<NAME>_ENDPOINT/TOKEN) when absent; an
   *  unconfigured provider answers PROVIDER_UNCONFIGURED. */
  providers?: ProcessDemoDeps["providers"];
  now?: () => number;
}

export const rowSchema = () =>
  resolver(z.object({ ok: z.literal(true) }).passthrough());

export interface RouteCtx {
  getDb: () => Database;
  domain: () => ProcessDemoDeps;
  /** Resolved webhook secret — undefined when unconfigured (the
   *  intake 503s, honest surface-absent). */
  webhookSecret: () => string | undefined;
  fail: (c: Context, err: unknown) => Response;
  badBody: (c: Context, msg: string) => Response;
}

export function makeRouteCtx(deps: ProcessDemoRouteDeps): RouteCtx {
  const getDb = deps.getDb ?? getDatabase;
  const domain = (): ProcessDemoDeps => {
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
      now: deps.now,
    };
  };
  const fail = (c: Context, err: unknown): Response => {
    if (err instanceof ProcessDemoError) {
      return errorResponse(
        c,
        err.status as never,
        err.code as never,
        err.message,
      );
    }
    return errorResponse(
      c,
      500,
      "INTERNAL_ERROR",
      err instanceof Error ? err.message : "internal error",
    );
  };
  const badBody = (c: Context, msg: string): Response =>
    errorResponse(c, 400, "INVALID_INPUT", msg);
  return {
    getDb,
    domain,
    webhookSecret: () => deps.webhookSecret ?? githubWebhookSecret(),
    fail,
    badBody,
  };
}
