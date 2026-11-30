/**
 * EPIC-268 / SLICE-268-05 — replay state derivation (D-266-9/28).
 *
 * Replay is presentation over a FIXED canonical timeline: the only
 * legal states are positions on the recorded event list (G23 —
 * deterministic at seq=N). Controls move the cursor; they never
 * create platform/financial events and never recompute verdicts.
 * The animation clock is not a business clock.
 */
import type { ExplorerProcessDetail, ExplorerTimelineEntry } from "./contract";

/** Replay speeds — D-266-9 fixed set (1×/2×/4×). */
export const REPLAY_SPEEDS = [1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

/** Base per-event interval at 1× — presentation pacing only. */
export const REPLAY_BASE_MS = 700;

export interface ReplayState {
  /** Index into the sorted timeline (cursor = position on the
   *  recorded list; ordinals may have gaps — position is by index). */
  cursor: number;
  /** Events whose ordinal position is at or before the cursor —
   *  the confirmed prefix (the only legal replay state). */
  covered: readonly ExplorerTimelineEntry[];
  /** stepRef values mentioned by covered events — steps proven to
   *  have activity at this position (deterministic, G23). */
  activeStepIds: ReadonlySet<string>;
  lastEvent?: ExplorerTimelineEntry;
}

export const maxCursor = (t: readonly ExplorerTimelineEntry[]): number =>
  Math.max(0, t.length - 1);

export const clampCursor = (
  c: number,
  t: readonly ExplorerTimelineEntry[],
): number => Math.min(Math.max(0, Math.trunc(c)), maxCursor(t));

/** Deterministic state at cursor position — same (timeline, cursor)
 *  always yields the same view. Entries are ordered by their DECLARED
 *  ordinal (268-08 audit: an unsorted upstream array must not make
 *  the "confirmed prefix" cover the wrong events). */
export function replayState(
  detail: Pick<ExplorerProcessDetail, "timeline">,
  cursor: number,
): ReplayState {
  const ordered = [...detail.timeline].sort((a, b) => a.ordinal - b.ordinal);
  const c = clampCursor(cursor, ordered);
  const covered = ordered.slice(0, c + 1);
  const active = new Set<string>();
  for (const e of covered) if (e.stepRef) active.add(e.stepRef);
  return {
    cursor: c,
    covered,
    activeStepIds: active,
    lastEvent: covered[covered.length - 1],
  };
}
