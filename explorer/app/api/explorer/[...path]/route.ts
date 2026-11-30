/**
 * Same-origin pass-through proxy for the public Explorer API.
 * Browser polls hit `/api/explorer/*` on this origin; the handler
 * forwards to `${API_BASE}/api/explorer/*` preserving method, query,
 * status, ETag and cache headers — the ETag/304 revalidation contract
 * (D-266-8) survives intact and no upstream CORS config is needed.
 * GET-only forwarding: shell consumes read APIs, never writes.
 */
import { API_BASE } from "@/lib/api";
import type { NextRequest } from "next/server";

const HOP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
]);

export async function GET(req: NextRequest) {
  const upstream = `${API_BASE}${new URL(req.url).pathname}${new URL(req.url).search}`;
  const headers = new Headers();
  const inm = req.headers.get("if-none-match");
  if (inm) headers.set("if-none-match", inm);

  let res: Response;
  try {
    res = await fetch(upstream, { headers, cache: "no-store" });
  } catch (e) {
    console.error("[proxy] upstream fetch failed", upstream, e);
    return Response.json(
      {
        error: {
          code: "SOURCE_UNAVAILABLE",
          message: "explorer API unreachable",
        },
      },
      { status: 503 },
    );
  }

  const out = new Headers();
  res.headers.forEach((v, k) => {
    if (!HOP_HEADERS.has(k.toLowerCase())) out.set(k, v);
  });
  return new Response(res.body, { status: res.status, headers: out });
}
