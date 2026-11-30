/**
 * Same-origin pass-through proxy for the public Explorer API.
 * Browser polls hit `/api/explorer/*` on this origin; the handler
 * forwards to `${API_BASE}/api/explorer/*` preserving query, status,
 * ETag and cache headers — the ETag/304 revalidation contract
 * (D-266-8) survives intact and no upstream CORS config is needed.
 * GET-only forwarding: shell consumes read APIs, never writes.
 *
 * 268-08 audit M-6 — the proxy is NOT a general relay: an explicit
 * path allow-list (worlds|maps|processes) bounds what may be fetched;
 * response headers pass through a whitelist (set-cookie, content-
 * encoding and non-JSON content-types never land on this origin).
 */
import { apiBase } from "@/lib/api-server";
import { downstreamHeaders, isAllowedExplorerPath } from "@/lib/proxy";
import type { NextRequest } from "next/server";

function errorBody(code: string, message: string, status: number) {
  return Response.json(
    { error: { code, message } },
    { status },
  );
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  if (!isAllowedExplorerPath(url.pathname)) {
    return errorBody(
      "INVALID_ID",
      "path is outside the explorer API allow-list",
      404,
    );
  }
  const upstream = `${apiBase()}${url.pathname}${url.search}`;
  const headers = new Headers();
  const inm = req.headers.get("if-none-match");
  if (inm) headers.set("if-none-match", inm);

  let res: Response;
  try {
    res = await fetch(upstream, { headers, cache: "no-store" });
  } catch (e) {
    console.error("[proxy] upstream fetch failed", upstream, e);
    return errorBody("SOURCE_UNAVAILABLE", "explorer API unreachable", 503);
  }

  // A non-JSON success body violates the API contract — relaying it
  // same-origin would serve upstream HTML/user content as explorer
  // content; surface an honest upstream failure instead (M-6).
  const ct = res.headers.get("content-type") ?? "";
  if (res.status === 200 && !ct.toLowerCase().includes("json")) {
    return errorBody(
      "DATA_UNAVAILABLE",
      "upstream returned a non-JSON body — contract violation surfaced, not relayed",
      502,
    );
  }

  return new Response(res.body, {
    status: res.status,
    headers: downstreamHeaders(res.headers),
  });
}
