/**
 * EPIC-267 / SLICE-267-03 — shared helpers for the Explorer API
 * surface (envelope, snapshot stamp, pagination, card projection,
 * error mapping). Split for the file-size caps; route registration
 * lives in explorer-api.ts (worlds/maps) and explorer-processes.ts.
 */

import { createHash } from "node:crypto";
import type { Context } from "hono";
import { resolver } from "hono-openapi";
import { z } from "zod";

import type { PublicationRegistry } from "../../lib/explorer/registry";
import type { ExplorerSourceDeps } from "../../lib/explorer/source";
import {
  ExplorerReadError,
  readExplorerProcess,
} from "../../lib/explorer/source";
import type {
  ExplorerProcess,
  ExplorerProcessDetail,
} from "../../lib/explorer/contract";
import type { SnapshotMeta } from "../../lib/explorer/view";

export const EXPLORER_BASE = "/api/explorer";
export const EXPLORER_ROUTES = [
  `${EXPLORER_BASE}/worlds`,
  `${EXPLORER_BASE}/worlds/:id`,
  `${EXPLORER_BASE}/maps/:id`,
  `${EXPLORER_BASE}/maps/:id/processes`,
  `${EXPLORER_BASE}/processes/:id`,
  `${EXPLORER_BASE}/processes/:id/timeline`,
];
/** Bound path params before they reach registry/store layers (M-3). */
export const EXPLORER_ID_RE = /^[\w.:-]{1,256}$/;
const CURSOR_RE = /^\d{1,10}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface ExplorerApiDeps extends ExplorerSourceDeps {
  registry?: PublicationRegistry;
  /** Anon polling cap per window per ip (default 60/min). */
  explorerRateLimitMax?: number;
  /** Injectable read seam — tests stub the canonical reads. */
  readProcess?: typeof readExplorerProcess;
}

/** Per-route context the registration functions share. */
export interface ExplorerRouteCtx {
  registry: PublicationRegistry;
  deps: ExplorerSourceDeps;
  read: typeof readExplorerProcess;
  now: () => number;
}

export const body = () =>
  resolver(z.object({ ok: z.literal(true) }).passthrough());

/** Error envelope — `{error:{code,message}}`, LedgerError discipline. */
export const xErr = (
  c: Context,
  status: 400 | 404 | 503,
  code: string,
  message: string,
): Response => c.json({ error: { code, message } }, status);

/** Strong ETag over the DATA payload only (snapshot is per-request
 *  meta — hashing it would make every poll look changed) + 304. */
export function send(
  c: Context,
  payload: Record<string, unknown>,
  snapshot: SnapshotMeta,
): Response {
  const etag = `"xplr-${createHash("sha256")
    .update(Buffer.from(JSON.stringify(payload), "utf8"))
    .digest("hex")
    .slice(0, 24)}"`;
  c.header("etag", etag);
  c.header("cache-control", "public, max-age=0, must-revalidate");
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  return c.json({ ...payload, snapshot });
}

export const snap = (
  version: string,
  consistency: SnapshotMeta["consistency"],
  now: () => number,
): SnapshotMeta => ({
  snapshotVersion: version,
  generatedAt: new Date(now()).toISOString(),
  consistency,
});

/** Config-read watermark: registry content hash, source-scoped. */
export const configSnap = (reg: PublicationRegistry, now: () => number) =>
  snap(`registry:${reg.version().slice(0, 24)}`, "CONSISTENT", now);

/** Detail → list card: explicit field pick = the whitelist itself —
 *  card fields are named, everything else structurally absent. */
export const cardOf = (d: ExplorerProcessDetail): ExplorerProcess => ({
  processId: d.processId,
  sourceRef: d.sourceRef,
  reality: d.reality,
  environment: d.environment,
  operatingMode: d.operatingMode,
  domain: d.domain,
  status: d.status,
  trust: d.trust,
});

/** Visibility re-check shared by the process routes (G68). */
export const visibleOr404 = (
  c: Context,
  registry: PublicationRegistry,
  id: string,
) => {
  const vis = registry.checkVisible(id);
  if (vis.ok) return vis.entry;
  return xErr(
    c,
    404,
    vis.reason,
    vis.reason === "PROCESS_HIDDEN"
      ? `process ${id} withdrawn`
      : `unknown process ${id}`,
  );
};

export const readFailure = (c: Context, err: ExplorerReadError): Response => {
  switch (err.code) {
    case "SOURCE_UNAVAILABLE":
      return xErr(c, 503, "SOURCE_UNAVAILABLE", err.message);
    case "DATA_UNAVAILABLE":
      return xErr(c, 503, "DATA_UNAVAILABLE", err.message);
    default:
      return xErr(c, 404, "NOT_FOUND", err.message);
  }
};

/** `?limit` bounded int; `?cursor` opaque numeric offset/ordinal. */
export function pageArgs(
  c: Context,
): { limit: number; cursor: number } | Response {
  const rawLimit = c.req.query("limit");
  const rawCursor = c.req.query("cursor");
  if (rawCursor !== undefined && !CURSOR_RE.test(rawCursor)) {
    return xErr(c, 400, "INVALID_PARAM", "invalid cursor");
  }
  const cursor = rawCursor === undefined ? 0 : Number(rawCursor);
  if (rawLimit === undefined) return { limit: DEFAULT_LIMIT, cursor };
  if (!CURSOR_RE.test(rawLimit)) {
    return xErr(c, 400, "INVALID_PARAM", "invalid limit");
  }
  const limit = Number(rawLimit);
  if (limit < 1 || limit > MAX_LIMIT) {
    return xErr(c, 400, "INVALID_PARAM", `limit 1..${MAX_LIMIT}`);
  }
  return { limit, cursor };
}
