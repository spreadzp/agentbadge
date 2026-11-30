/**
 * Server-only fetchers — snapshot reads bypass the Next cache
 * (cache: "no-store"). Kept apart from ./api.ts because the
 * relative-base resolution reads request headers via next/headers,
 * which cannot appear in a module reaching the client bundle.
 * (Same separation as agentbadge-demo/lib/api-server.ts.)
 */
import "server-only";
import { z } from "zod";
import { ExplorerApiError, parseEnvelope } from "./api";
import {
  ExplorerMapDescriptorSchema,
  ExplorerProcessDetailSchema,
  ExplorerProcessSchema,
  ExplorerTimelineEntrySchema,
  WorldViewSchema,
} from "./contract";

/** Upstream API origin — server-side only (this module never reaches
 *  the client bundle). Resolved lazily at request time: in production
 *  an unset var is an honest upstream failure, not a silent localhost
 *  fallback (268-08 audit nit). Dev default is the local Hono server;
 *  prod deploys set NEXT_PUBLIC_EXPLORER_API=https://agentbadge.xyz. */
export function apiBase(): string {
  const base = process.env.NEXT_PUBLIC_EXPLORER_API;
  if (base) return base;
  if (process.env.NODE_ENV === "production") {
    throw new ExplorerApiError(
      503,
      "SOURCE_UNAVAILABLE",
      "NEXT_PUBLIC_EXPLORER_API is not configured — upstream origin unknown",
    );
  }
  return "http://localhost:4021";
}

/** Fetch upstream; error envelopes become ExplorerApiError with the
 *  contract code (NOT_FOUND / PROCESS_HIDDEN / DATA_UNAVAILABLE…). */
async function ssrGet<T>(path: string, inner: z.ZodType<T>) {
  const res = await fetch(`${apiBase()}${path}`, { cache: "no-store" });
  return parseEnvelope(res, inner);
}

export const ssrWorlds = () =>
  ssrGet("/api/explorer/worlds", z.object({ worlds: z.array(WorldViewSchema) }));

export const ssrWorld = (id: string) =>
  ssrGet(
    `/api/explorer/worlds/${encodeURIComponent(id)}`,
    z.object({
      world: WorldViewSchema,
      maps: z.array(ExplorerMapDescriptorSchema),
    }),
  );

export const ssrMap = (id: string) =>
  ssrGet(
    `/api/explorer/maps/${encodeURIComponent(id)}`,
    z.object({ map: ExplorerMapDescriptorSchema }),
  );

export const ssrMapProcesses = (id: string) =>
  ssrGet(
    `/api/explorer/maps/${encodeURIComponent(id)}/processes`,
    z.object({
      processes: z.array(ExplorerProcessSchema),
      nextCursor: z.string().optional(),
      unavailableProcessIds: z.array(z.string()).optional(),
      state: z.string().optional(),
    }),
  );

export const ssrProcess = (id: string) =>
  ssrGet(
    `/api/explorer/processes/${encodeURIComponent(id)}`,
    z.object({ process: ExplorerProcessDetailSchema }),
  );

export const ssrTimeline = (id: string, cursor?: string) =>
  ssrGet(
    `/api/explorer/processes/${encodeURIComponent(id)}/timeline${
      cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""
    }`,
    z.object({
      timeline: z.array(ExplorerTimelineEntrySchema),
      nextCursor: z.string().optional(),
      state: z.string().optional(),
    }),
  );

export { ExplorerApiError };
