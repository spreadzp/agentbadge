/**
 * EPIC-267 / SLICE-267-03 — process detail + timeline endpoints.
 *
 *   GET /api/explorer/processes/:id           full process detail
 *   GET /api/explorer/processes/:id/timeline  paginated canonical timeline
 *
 * Registry-gated (G68 — re-check every request), live canonical read,
 * never a replay copy. Timeline pages by `ordinal > cursor` (shipment
 * seq or source array index — the canonical order key).
 */

import { describeRoute } from "hono-openapi";
import type { Hono } from "hono";

import { ExplorerReadError } from "../../lib/explorer/source";
import {
  EXPLORER_BASE,
  EXPLORER_ID_RE,
  body,
  pageArgs,
  readFailure,
  send,
  snap,
  visibleOr404,
  xErr,
  type ExplorerRouteCtx,
} from "./shared";

export function registerExplorerProcessRoutes(
  r: Hono,
  ctx: ExplorerRouteCtx,
): void {
  r.get(
    `${EXPLORER_BASE}/processes/:id`,
    describeRoute({
      tags: ["Explorer"],
      summary:
        "Process detail — canonical timeline + steps + economics + " +
        "trust metadata (registry-gated, live read)",
      responses: {
        200: {
          description: "{process, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        400: { description: "Malformed id" },
        404: { description: "Not published / withdrawn / not replayable" },
        503: { description: "Canonical source failed" },
      },
    }),
    async (c) => {
      const id = c.req.param("id");
      if (!EXPLORER_ID_RE.test(id)) {
        return xErr(c, 400, "INVALID_ID", "invalid processId");
      }
      const entry = visibleOr404(c, ctx.registry, id);
      if (entry instanceof Response) return entry;
      try {
        const read = await ctx.read(entry, ctx.deps);
        return send(c, { process: read.detail }, read.snapshot);
      } catch (err) {
        if (err instanceof ExplorerReadError) return readFailure(c, err);
        throw err;
      }
    },
  );

  r.get(
    `${EXPLORER_BASE}/processes/:id/timeline`,
    describeRoute({
      tags: ["Explorer"],
      summary: "Canonical timeline slice — ordinal-paged, source verbatim",
      responses: {
        200: {
          description: "{timeline, nextCursor?, state?, snapshot}",
          content: { "application/json": { schema: body() } },
        },
        304: { description: "Unchanged (If-None-Match)" },
        400: { description: "Malformed id / invalid limit|cursor" },
        404: { description: "Not published / withdrawn" },
        503: { description: "Canonical source failed" },
      },
    }),
    async (c) => {
      const id = c.req.param("id");
      if (!EXPLORER_ID_RE.test(id)) {
        return xErr(c, 400, "INVALID_ID", "invalid processId");
      }
      const page = pageArgs(c);
      if (page instanceof Response) return page;
      const entry = visibleOr404(c, ctx.registry, id);
      if (entry instanceof Response) return entry;
      let read;
      try {
        read = await ctx.read(entry, ctx.deps);
      } catch (err) {
        if (err instanceof ExplorerReadError) {
          // No canonical stream → honest semantic empty state
          // (D-266-16), not a technical 5xx.
          if (err.code === "NO_REPLAY_AVAILABLE") {
            return send(
              c,
              { timeline: [], state: "NO_REPLAY_AVAILABLE" },
              snap("none", "DEGRADED", ctx.now),
            );
          }
          return readFailure(c, err);
        }
        throw err;
      }
      const items = read.detail.timeline.filter(
        (t) => t.ordinal > page.cursor - 1,
      );
      const slice = items.slice(0, page.limit);
      const last = slice[slice.length - 1];
      const nextCursor =
        slice.length < items.length && last !== undefined
          ? String(last.ordinal + 1)
          : undefined;
      return send(
        c,
        {
          timeline: slice,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        },
        read.snapshot,
      );
    },
  );
}
