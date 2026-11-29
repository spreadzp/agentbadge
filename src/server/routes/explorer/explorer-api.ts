/**
 * EPIC-267 / SLICE-267-03 — Public Explorer API (D-266-23/30/31):
 *
 *   GET /api/explorer/worlds                  world-view cards
 *   GET /api/explorer/worlds/:id              world + its map descriptors
 *   GET /api/explorer/maps/:id                map descriptor
 *   GET /api/explorer/maps/:id/processes      paginated published cards
 *   GET /api/explorer/processes/:id           full process detail
 *   GET /api/explorer/processes/:id/timeline  paginated canonical timeline
 *
 * GET-only; abuse control is the scoped rate limiter, not auth.
 * Visibility is the publication registry — serving-time re-check on
 * EVERY request (G68): never-registered → NOT_FOUND, withdrawn →
 * PROCESS_HIDDEN (both 404, distinguished by `error.code`).
 *
 * Whitelist is structural (D-266-10): bodies are built ONLY from
 * contract shapes — evidence uri/content, operator principals,
 * session internals have no field to leak through. Every response
 * carries `snapshot` (D-266-31): source-scoped snapshotVersion +
 * CONSISTENT/DEGRADED, never a fabricated watermark.
 *
 * Error envelope `{error:{code,message}}` (LedgerError discipline);
 * empty ≠ error — genuine empty states are 200-level `state` markers
 * (D-266-16). Route registration split for file caps — process
 * endpoints live in ./explorer-processes.ts.
 */

import { Hono } from "hono";
import { describeRoute } from "hono-openapi";

import { createRateLimiter } from "../../middleware/rate-limit";
import { getPublicationRegistry } from "../../lib/explorer/registry";
import { EXPLORER_MAPS, EXPLORER_WORLDS } from "../../lib/explorer/worlds-data";
import { readExplorerProcess } from "../../lib/explorer/source";
import type {
  ExplorerProcess,
} from "../../lib/explorer/contract";
import type { ExplorerEmptyState } from "../../lib/explorer/view";
import {
  EXPLORER_BASE,
  EXPLORER_ID_RE,
  EXPLORER_ROUTES,
  body,
  cardOf,
  configSnap,
  pageArgs,
  send,
  snap,
  xErr,
  type ExplorerApiDeps,
  type ExplorerRouteCtx,
} from "./shared";
import { registerExplorerProcessRoutes } from "./explorer-processes";

export { EXPLORER_BASE, type ExplorerApiDeps };

export function createExplorerApiRoutes(deps: ExplorerApiDeps = {}): Hono {
  const r = new Hono();
  const ctx: ExplorerRouteCtx = {
    registry: deps.registry ?? getPublicationRegistry(),
    deps,
    read: deps.readProcess ?? readExplorerProcess,
    now: deps.now ?? Date.now,
  };

  r.use(
    `${EXPLORER_BASE}/*`,
    createRateLimiter({
      routes: EXPLORER_ROUTES,
      max: deps.explorerRateLimitMax ?? 60,
      keyBy: "ip",
    }),
  );

  r.get(
    `${EXPLORER_BASE}/worlds`,
    describeRoute({
      tags: ["Explorer"],
      summary: "World-view cards — LIVE/RECORDED viewing-mode configs",
      responses: {
        200: {
          description: "{worlds, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        429: { description: "Rate limited" },
      },
    }),
    (c) =>
      send(
        c,
        {
          worlds: EXPLORER_WORLDS,
          ...(EXPLORER_WORLDS.length === 0
            ? { state: "EMPTY_WORLD" satisfies ExplorerEmptyState }
            : {}),
        },
        configSnap(ctx.registry, ctx.now),
      ),
  );

  r.get(
    `${EXPLORER_BASE}/worlds/:id`,
    describeRoute({
      tags: ["Explorer"],
      summary: "World detail + its map descriptors",
      responses: {
        200: {
          description: "{world, maps, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        400: { description: "Malformed id" },
        404: { description: "Unknown worldViewId" },
      },
    }),
    (c) => {
      const id = c.req.param("id");
      if (!EXPLORER_ID_RE.test(id)) {
        return xErr(c, 400, "INVALID_ID", "invalid worldViewId");
      }
      const world = EXPLORER_WORLDS.find((w) => w.worldViewId === id);
      if (world === undefined) {
        return xErr(c, 404, "NOT_FOUND", `unknown world ${id}`);
      }
      const maps = EXPLORER_MAPS.filter((m) =>
        world.mapIds.includes(m.ref.mapId),
      );
      return send(c, { world, maps }, configSnap(ctx.registry, ctx.now));
    },
  );

  r.get(
    `${EXPLORER_BASE}/maps/:id`,
    describeRoute({
      tags: ["Explorer"],
      summary: "Map descriptor — ref + coordinate space + served sources",
      responses: {
        200: {
          description: "{map, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        400: { description: "Malformed id" },
        404: { description: "Unknown mapId" },
      },
    }),
    (c) => {
      const id = c.req.param("id");
      if (!EXPLORER_ID_RE.test(id)) {
        return xErr(c, 400, "INVALID_ID", "invalid mapId");
      }
      const map = EXPLORER_MAPS.find((m) => m.ref.mapId === id);
      if (map === undefined) {
        return xErr(c, 404, "NOT_FOUND", `unknown map ${id}`);
      }
      return send(c, { map }, configSnap(ctx.registry, ctx.now));
    },
  );

  r.get(
    `${EXPLORER_BASE}/maps/:id/processes`,
    describeRoute({
      tags: ["Explorer"],
      summary:
        "Published process cards for a map — registry allowlist, " +
        "live canonical read per card (registry stores no state)",
      responses: {
        200: {
          description:
            "{processes, nextCursor?, unavailableProcessIds?, state?, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        400: { description: "Malformed id / invalid limit|cursor" },
        404: { description: "Unknown mapId" },
      },
    }),
    async (c) => {
      const id = c.req.param("id");
      if (!EXPLORER_ID_RE.test(id)) {
        return xErr(c, 400, "INVALID_ID", "invalid mapId");
      }
      const map = EXPLORER_MAPS.find((m) => m.ref.mapId === id);
      if (map === undefined) {
        return xErr(c, 404, "NOT_FOUND", `unknown map ${id}`);
      }
      const page = pageArgs(c);
      if (page instanceof Response) return page;
      const published = ctx.registry
        .listPublished()
        .filter((e) => map.servedSourceTypes.includes(e.sourceType));
      if (published.length === 0) {
        const state: ExplorerEmptyState =
          ctx.registry.listPublished().length === 0
            ? "NO_PUBLIC_PROCESSES"
            : "EMPTY_WORLD";
        return send(
          c,
          { processes: [], state },
          configSnap(ctx.registry, ctx.now),
        );
      }
      const slice = published.slice(page.cursor, page.cursor + page.limit);
      const processes: ExplorerProcess[] = [];
      const unavailable: string[] = [];
      for (const entry of slice) {
        try {
          processes.push(
            cardOf((await ctx.read(entry, ctx.deps)).detail),
          );
        } catch {
          // A published id that cannot be read right now is surfaced
          // honestly — never silently dropped from the scene.
          unavailable.push(entry.processId);
        }
      }
      const nextCursor =
        page.cursor + slice.length < published.length
          ? String(page.cursor + slice.length)
          : undefined;
      return send(
        c,
        {
          processes,
          ...(nextCursor === undefined ? {} : { nextCursor }),
          ...(unavailable.length === 0
            ? {}
            : { unavailableProcessIds: unavailable }),
        },
        snap(
          `registry:${ctx.registry.version().slice(0, 24)}`,
          unavailable.length === 0 ? "CONSISTENT" : "DEGRADED",
          ctx.now,
        ),
      );
    },
  );

  registerExplorerProcessRoutes(r, ctx);
  return r;
}
