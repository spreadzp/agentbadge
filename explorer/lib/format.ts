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

export function shortId(id: string, head = 10): string {
  return id.length <= head + 3 ? id : `${id.slice(0, head)}…`;
}

/** Color-independent status mark (D-266-29): a status is a WORD plus
 *  a glyph — never color alone, locale/contrast independent. Unknown
 *  statuses keep a neutral mark rather than guessing a meaning. */
const STATUS_MARK: Record<string, string> = {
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
};

export function statusMark(status: string): string {
  return `${STATUS_MARK[status.toLowerCase()] ?? "·"} ${status}`;
}
