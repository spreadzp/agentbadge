/**
 * SLICE-245-9 R5 (EPIC-245): the money-orphan registry (R5 audit
 * H-5). A Promise.race timeout abandons the executor promise but
 * cannot cancel the domain call — the attempt stays possibly-live
 * and may still commit. While that is true, no second executor call
 * may enter the same pid:stepId (two live domain calls is exactly
 * the double-spend the single-flight leg exists to prevent).
 *
 * Scope is deliberately in-process: the cross-replica anchor is the
 * DOMAIN's own dedup (supply-chain settles on hop.jobId; the chain
 * executor dedups on the onchain job status — the forwarded
 * idempotencyKey is a contract seam, inert until impls persist it).
 * The registry closes the
 * same-process window the journal cannot see — a row rescheduled
 * after timeout looks claimable while its orphan is still live.
 *
 * Entries are marks with a bounded grace: beyond ORPHAN_GRACE_MS we
 * assume the orphaned call settled (domain dedup protects the tail)
 * rather than blocking the step forever on an unbounded guess.
 */

/** Bounded grace after which an orphan is assumed settled (R5 H-5).
 *  Exported so dispatch-exec can clamp the executor timeout BELOW it —
 *  a timeout longer than the grace would let the mark expire mid-call
 *  (R6 M-5). */
export const ORPHAN_GRACE_MS = 300_000;

/** key `pid:stepId` → live-until (ms epoch). */
const ORPHANS = new Map<string, number>();

const keyOf = (pid: string, stepId: string): string => `${pid}:${stepId}`;

const prune = (now: number): void => {
  for (const [k, until] of ORPHANS) if (until <= now) ORPHANS.delete(k);
};

/**
 * Mark that an executor call for this step is (or may become)
 * orphaned-live. Called at executor ENTRY on money rows — a crash
 * or lease-expiry mid-call leaves the mark behind even when no
 * outcome mapper ever runs.
 */
export const markOrphanLive = (
  pid: string,
  stepId: string,
  now: number,
): void => {
  prune(now);
  ORPHANS.set(keyOf(pid, stepId), now + ORPHAN_GRACE_MS);
};

/**
 * The executor call returned — any resolved outcome (DONE/FAILED/
 * REJECTED/DEFERRED, or a non-timeout throw) means the promise is
 * dead. Only a timeout leaves the mark standing.
 */
export const clearOrphanLive = (pid: string, stepId: string): void => {
  ORPHANS.delete(keyOf(pid, stepId));
};

/** Live-until for a possibly-orphaned step, or null when clear. */
export const orphanLiveUntil = (
  pid: string,
  stepId: string,
  now: number,
): number | null => {
  prune(now);
  return ORPHANS.get(keyOf(pid, stepId)) ?? null;
};

/** Test seam — the registry is module-scoped; suites share it across
 *  cases that reuse pid:stepId conventions (R5 H-5). */
export function resetOrphansForTests(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("resetOrphansForTests is a test seam");
  }
  ORPHANS.clear();
}
