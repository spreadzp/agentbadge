/**
 * SLICE-244-3 §3 (R3-12, A3): custody windows — pure, deterministic.
 *
 * Windows are half-open over server append time of canonical event
 * envelopes; payload-declared event times are diagnostic-only and never
 * enter this module. Pay is NOT a custody boundary. Equal boundary
 * timestamps attribute by canonical event seq, never by ts alone.
 */

export interface HandoffBoundary {
  /** Canonical event seq — the only tie-breaker for equal timestamps. */
  eventSeq: number;
  /** serverAppendAt of the canonical event envelope, ISO UTC ms. */
  serverAppendAt: string;
}

export type HopKind = "completed" | "pre-settlement" | "final";

export interface CustodyWindow {
  /** Inclusive. */
  from: string;
  /** Exclusive. */
  to: string;
  fromMs: number;
  toMs: number;
}

export class CustodyWindowError extends Error {
  readonly code: "CUSTODY_MONOTONICITY_VIOLATION" | "CUSTODY_INPUT_INVALID";
  constructor(code: CustodyWindowError["code"], message: string) {
    super(message);
    this.name = "CustodyWindowError";
    this.code = code;
  }
}

/** Terminal integrity error per A3: server append times must be monotonic
 *  non-decreasing across hops when ordered by canonical event seq. */
export function assertMonotonicBoundaries(boundaries: readonly HandoffBoundary[]): void {
  const sorted = [...boundaries].sort((a, b) => a.eventSeq - b.eventSeq);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = Date.parse(sorted[i - 1]!.serverAppendAt);
    const cur = Date.parse(sorted[i]!.serverAppendAt);
    if (!Number.isFinite(prev) || !Number.isFinite(cur)) {
      throw new CustodyWindowError("CUSTODY_INPUT_INVALID", "serverAppendAt must be a valid ISO timestamp");
    }
    if (cur < prev) {
      throw new CustodyWindowError(
        "CUSTODY_MONOTONICITY_VIOLATION",
        `serverAppendAt decreases between eventSeq ${sorted[i - 1]!.eventSeq} and ${sorted[i]!.eventSeq} — terminal integrity error`,
      );
    }
  }
}

/**
 * Windows per spec:
 *   completed/audit hop:  [handoff_i.appendAt, handoff_{i+1}.appendAt)
 *   pre-settlement hop:   [handoff_i.appendAt, evaluationAt)
 *   final hop:            [handoff_last.appendAt, evaluationAt)
 */
export function custodyWindow(args: {
  kind: HopKind;
  handoff: HandoffBoundary;
  nextHandoff?: HandoffBoundary;
  evaluationAt: string;
}): CustodyWindow {
  const fromMs = Date.parse(args.handoff.serverAppendAt);
  const evalMs = Date.parse(args.evaluationAt);
  if (!Number.isFinite(fromMs) || !Number.isFinite(evalMs)) {
    throw new CustodyWindowError("CUSTODY_INPUT_INVALID", "timestamps must be valid ISO");
  }
  if (args.kind === "completed") {
    if (!args.nextHandoff) {
      throw new CustodyWindowError("CUSTODY_INPUT_INVALID", "completed hop requires nextHandoff");
    }
    const toMs = Date.parse(args.nextHandoff.serverAppendAt);
    if (!Number.isFinite(toMs)) {
      throw new CustodyWindowError("CUSTODY_INPUT_INVALID", "nextHandoff.serverAppendAt must be valid ISO");
    }
    return { from: args.handoff.serverAppendAt, to: args.nextHandoff.serverAppendAt, fromMs, toMs };
  }
  return { from: args.handoff.serverAppendAt, to: args.evaluationAt, fromMs, toMs: evalMs };
}

/** Half-open membership: effective measuredAt (observedAt, UTC ms) inside
 *  window. Boundary exact: from inclusive, to exclusive — golden-vectored. */
export function insideWindow(window: CustodyWindow, measuredAt: string): boolean {
  const t = Date.parse(measuredAt);
  return Number.isFinite(t) && t >= window.fromMs && t < window.toMs;
}

/**
 * Attribution under equal timestamps (A3): when two handoffs share one
 * serverAppendAt, a measurement exactly at that ts belongs to the LATER
 * hop — because the earlier hop's window is [ts, ts) = empty by half-open
 * semantics. This helper exists to make the rule explicit rather than
 * emergent: attribute by canonical event seq order, never ts alone.
 * Returns the index (into seq-sorted boundaries) of the owning hop, or -1.
 */
export function attributeBySeq(args: {
  boundaries: readonly HandoffBoundary[];
  evaluationAt: string;
  measuredAt: string;
}): number {
  assertMonotonicBoundaries(args.boundaries);
  const sorted = [...args.boundaries].sort((a, b) => a.eventSeq - b.eventSeq);
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const isLast = i === sorted.length - 1;
    const window = custodyWindow({
      kind: isLast ? "final" : "completed",
      handoff: sorted[i]!,
      nextHandoff: isLast ? undefined : sorted[i + 1],
      evaluationAt: args.evaluationAt,
    });
    if (insideWindow(window, args.measuredAt)) return i;
  }
  return -1;
}
