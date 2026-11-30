/**
 * Display helpers — pure formatting, no business logic (G31: shell
 * renders projections, never computes status/economics).
 */

/** "Updated Ns ago" — D-266-8/31: the honest freshness label is the
 *  snapshot's generatedAt, never the client's fetch time. */
export function updatedAgo(generatedAtIso: string, nowMs: number): string {
  const ms = nowMs - Date.parse(generatedAtIso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const s = Math.floor(ms / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

/** Strip Unicode control/format chars (Cc/Cf) from upstream strings
 *  before they reach the DOM — zero-width and bidi marks must not
 *  reshape what the shell displays (268-08 audit nit). */
export function cleanText(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}]/gu, "");
}

export function shortId(id: string, head = 10): string {
  const clean = cleanText(id);
  return clean.length <= head + 3 ? clean : `${clean.slice(0, head)}…`;
}

/** Color-independent status mark (D-266-29): a status is a WORD plus
 *  a glyph — never color alone, locale/contrast independent. Unknown
 *  statuses keep a neutral mark rather than guessing a meaning. */
/** Null-prototype table — upstream status strings ("constructor"
 *  et al.) must not hit Object.prototype members (268-08 audit M-4). */
const STATUS_MARK: Record<string, string> = Object.assign(
  Object.create(null),
  {
    verified: "✓",
    completed: "✓",
    accepted: "✓",
    settled: "✓",
    pending: "…",
    in_progress: "→",
    disputed: "!",
    rejected: "✗",
    failed: "✗",
    withdrawn: "—",
  },
);

export function statusMark(status: string): string {
  const clean = cleanText(status);
  return `${STATUS_MARK[clean.toLowerCase()] ?? "·"} ${clean}`;
}

/** Data-driven URL → safe href or undefined (268-08 audit, F-1):
 *  upstream strings are untrusted — only https: may become a link;
 *  javascript:/data:/file:/relative garbage renders as plain text
 *  instead of executing on click. Credentials in the URL are
 *  stripped — `https://user@host` never reaches an href. */
export function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return undefined;
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return undefined;
  }
}

/** Display hostname for a safe href — the link text shows WHERE it
 *  goes, not a generic "verification link" (268-08 audit nit). */
export function hrefHost(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}
