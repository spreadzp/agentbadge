/**
 * Same-origin proxy guards (268-08 audit M-6) — pure functions so the
 * relay policy is unit-testable without spinning up a route handler.
 *
 * The proxy exists to forward `/api/explorer/*` polls to the upstream
 * API origin. It is NOT a general relay: the path allow-list names the
 * three public resource families verbatim, any residual `.`/percent
 * segment is rejected, and upstream response headers are forwarded
 * through a small whitelist — upstream `set-cookie`, `content-encoding`
 * or a non-JSON content-type must never land on the explorer origin.
 */

/** Public resource families the explorer consumes — nothing else is
 *  relayed, ever (read-only surface; 267 contract). */
const ALLOWED_PATH = /^\/api\/explorer\/(worlds|maps|processes)(\/[^/]*)*$/;

/** Is this normalized request path a permitted upstream forward?
 *  `pathname` comes from `new URL(req.url).pathname` — the WHATWG
 *  parser has already collapsed dot-segments (including %2e), so a
 *  traversal attempt arrives here already rewritten and simply fails
 *  the allow-list. Residual `%` or `.` segments are rejected too. */
export function isAllowedExplorerPath(pathname: string): boolean {
  if (!ALLOWED_PATH.test(pathname)) return false;
  return !pathname
    .split("/")
    .some((seg) => seg === "." || seg === ".." || seg.includes("%"));
}

/** Response headers worth relaying — everything else is dropped.
 *  `content-encoding` is intentionally absent: undici already decoded
 *  the body, forwarding the header would double-decompress at the
 *  client. `set-cookie` is absent: the upstream must never plant
 *  cookies on the explorer origin. */
const RELAYABLE_HEADERS = new Set([
  "etag",
  "cache-control",
  "retry-after",
  "content-type",
]);

/** Build the downstream response headers: whitelisted relays +
 *  nosniff. Content-type is only relayed when it is JSON — the API
 *  contract is JSON-only, and an upstream HTML/user-content page
 *  must never be served same-origin (nosniff backs it up). */
export function downstreamHeaders(upstream: Headers): Headers {
  const out = new Headers();
  upstream.forEach((v, k) => {
    if (RELAYABLE_HEADERS.has(k.toLowerCase())) out.set(k, v);
  });
  const ct = out.get("content-type");
  if (ct !== null && !ct.toLowerCase().includes("json")) {
    out.delete("content-type");
  }
  out.set("x-content-type-options", "nosniff");
  return out;
}
