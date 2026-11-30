/**
 * Explorer API client — anonymous GETs only, no write APIs, no
 * accounts (D-266-17). Every response carries `snapshot`
 * (SnapshotMeta, D-266-31); the envelope separates it from the typed
 * payload. Client-side polling goes through the same-origin proxy
 * (/api/explorer/* → upstream) so browser revalidation never depends
 * on upstream CORS; ETag/If-None-Match keeps unchanged polls at 304.
 *
 * The upstream origin (API_BASE) lives ONLY in lib/api-server.ts —
 * a client-bundle module must never inline the upstream host
 * (268-08 audit nit: NEXT_PUBLIC_* literals leak into the bundle).
 */
import {
  ExplorerErrorSchema,
  SnapshotMetaSchema,
  type ExplorerEnvelope,
  type ExplorerError,
  type SnapshotMeta,
} from "./contract";
import { z, ZodError } from "zod";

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
 *  contract error code on error envelopes (PROCESS_HIDDEN et al.).
 *  268-08 audit M-7: a body that is not JSON, or a payload that fails
 *  the wire schema, is CONTRACT_DRIFT — surfaced as its own honest
 *  error, not mislabeled "API unreachable" and never dumped with
 *  upstream schema paths. */
export async function parseEnvelope<T>(
  res: Response,
  inner: z.ZodType<T>,
): Promise<ExplorerEnvelope<T>> {
  let json: Record<string, unknown>;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ExplorerApiError(
      res.status,
      "CONTRACT_DRIFT",
      "upstream returned a non-JSON body — the explorer.v1 contract was not honored",
    );
  }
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
  try {
    const snapshot = SnapshotMetaSchema.parse(json.snapshot);
    const payload = { ...json };
    delete payload.snapshot; // clone-level delete — `json` itself stays intact
    return {
      data: inner.parse(payload),
      snapshot,
      etag: res.headers.get("etag"),
    };
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ExplorerApiError(
        res.status,
        "CONTRACT_DRIFT",
        "upstream payload failed explorer.v1 contract validation — the view is withheld rather than rendered wrong",
      );
    }
    throw err;
  }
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

/** Monotonicity guard (268-08 audit M-7): a snapshot that is OLDER
 *  than the confirmed one (stale replica, CDN replay) must not
 *  replace newer data — `generatedAt` is the honest watermark;
 *  `appliedThroughSeq` breaks ties when clocks agree. */
export function isStaleSnapshot(
  current: SnapshotMeta,
  incoming: SnapshotMeta,
): boolean {
  const cur = Date.parse(current.generatedAt);
  const inc = Date.parse(incoming.generatedAt);
  if (Number.isFinite(cur) && Number.isFinite(inc) && inc < cur) {
    return true;
  }
  if (current.appliedThroughSeq && incoming.appliedThroughSeq) {
    return BigInt(incoming.appliedThroughSeq) < BigInt(current.appliedThroughSeq);
  }
  return false;
}

export type { SnapshotMeta };
