/**
 * Explorer API client — anonymous GETs only, no write APIs, no
 * accounts (D-266-17). Every response carries `snapshot`
 * (SnapshotMeta, D-266-31); the envelope separates it from the typed
 * payload. Client-side polling goes through the same-origin proxy
 * (/api/explorer/* → upstream) so browser revalidation never depends
 * on upstream CORS; ETag/If-None-Match keeps unchanged polls at 304.
 */
import {
  ExplorerErrorSchema,
  SnapshotMetaSchema,
  type ExplorerEnvelope,
  type ExplorerError,
  type SnapshotMeta,
} from "./contract";
import { z } from "zod";

/** Upstream API origin — server-side fetches and the proxy use it.
 *  Dev default is the local Hono server; prod deploys set
 *  NEXT_PUBLIC_EXPLORER_API=https://agentbadge.xyz. */
export const API_BASE =
  process.env.NEXT_PUBLIC_EXPLORER_API ?? "http://localhost:4021";

/** Browser-side base — same-origin proxy, never the upstream host. */
export const CLIENT_BASE = "/api/explorer";

export class ExplorerApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ExplorerError["error"]["code"],
    message: string,
  ) {
    super(message);
    this.name = "ExplorerApiError";
  }
}

/** Parse `{...payload, snapshot}`; throws ExplorerApiError carrying the
 *  contract error code on error envelopes (PROCESS_HIDDEN et al.). */
export async function parseEnvelope<T>(
  res: Response,
  inner: z.ZodType<T>,
): Promise<ExplorerEnvelope<T>> {
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const err = ExplorerErrorSchema.safeParse(json);
    if (err.success) {
      throw new ExplorerApiError(
        res.status,
        err.data.error.code,
        err.data.error.message,
      );
    }
    throw new ExplorerApiError(
      res.status,
      `HTTP_${res.status}`,
      `request failed (${res.status})`,
    );
  }
  const snapshot = SnapshotMetaSchema.parse(json.snapshot);
  delete json.snapshot;
  return {
    data: inner.parse(json),
    snapshot,
    etag: res.headers.get("etag"),
  };
}

/** Browser-side poll against the same-origin proxy — ETag-aware;
 *  returns "unchanged" on 304. */
export async function pollOnce<T>(
  path: string,
  inner: z.ZodType<T>,
  etag: string | null,
): Promise<ExplorerEnvelope<T> | "unchanged"> {
  const res = await fetch(`${CLIENT_BASE}${path}`, {
    headers: etag ? { "If-None-Match": etag } : {},
  });
  if (res.status === 304) return "unchanged";
  return parseEnvelope(res, inner);
}

export type { SnapshotMeta };
