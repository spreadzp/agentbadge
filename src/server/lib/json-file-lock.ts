/**
 * 237-10 N-8: advisory lockfile around JSON store read-modify-write.
 *
 * The outbox's in-process coalescing can't cover a second writer —
 * `scripts/process-anchor-retry.ts` runs while the server's timers
 * fire, and containers sharing a volume can even share PID 1. Both
 * would read a stale snapshot and rename over each other's rows.
 *
 *   withFileLock(path, fn) — takes `${path}.lock` via O_EXCL create,
 *   runs fn (read → mutate → write → rename), releases.
 *
 * Semantics: advisory (all our writers cooperate; a hostile process
 * can still ignore it — same guarantee class as the file itself).
 * Stale locks (holder died mid-write) are broken after STALE_MS by
 * mtime; acquisition spins up to WAIT_MS then throws loudly — never
 * a silent skip that would let a resend slip through.
 */
import { closeSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";

const WAIT_MS = 5_000;
const STALE_MS = 30_000;
const SPIN_MS = 5;

function spinSleep(ms: number): void {
  try {
    // Bun main thread can't Atomics.wait — Bun.sleepSync is the
    // synchronous sleep here.
    (Bun as { sleepSync?: (ms: number) => void }).sleepSync?.(ms);
  } catch {
    /* non-Bun runtime — busy spin is tolerable at 5ms granularity */
  }
}

export function withFileLock<T>(path: string, fn: () => T): T {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx"); // O_EXCL — atomic acquire
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // held — break a stale lock or wait for release.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue; // lock vanished between stat attempts → retry
      }
      if (Date.now() > deadline) {
        throw new Error(
          `json store lock ${lockPath}: acquisition timed out (writer deadlock or stolen lock)`,
        );
      }
      spinSleep(SPIN_MS);
      continue;
    }
    try {
      writeFileSync(fd, String(process.pid));
      return fn();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(lockPath);
      } catch {
        /* already gone — a stale-break removed it; harmless */
      }
    }
  }
}
