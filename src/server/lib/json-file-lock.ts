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
 * A lock is stale when older than STALE_MS — mtime is the ONLY signal:
 * a pid probe is wrong across containers (N-31: a live holder in
 * container A has ESRCH'd pid from B). Breaking serializes behind a
 * `${path}.break` lock (N-30): the stale re-check + unlink happen
 * inside it, so two waiters can't rename-swap each other's live
 * locks. Release unlinks only when the file still carries OUR token —
 * a stalled holder can't delete a successor.
 * N-42/N-52 (documented best-effort): beyond STALE_MS a live-but-
 * stalled holder's lock can be broken; keep holds far under 30s. The
 * residual stat→unlink race is reachable whenever a holder releases
 * inside a breaker's stat→unlink window — accepted; holds are short.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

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

function stale(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > STALE_MS;
  } catch {
    return false; // vanished between calls — the retry loop handles it
  }
}

/** N-30: break the lock while holding `${lockPath}.break` — the
 *  stale re-check and unlink are atomic wrt other breakers, so a
 *  second waiter can't unlink a lock the first just created. */
function breakLock(lockPath: string): void {
  const brk = `${lockPath}.break`;
  let bfd: number | undefined;
  for (let i = 0; i < 2 && bfd === undefined; i++) {
    try {
      bfd = openSync(brk, "wx");
    } catch {
      // .break exists — if it's itself stale (crashed breaker) remove
      // it once and retry; otherwise another breaker owns the decision.
      if (stale(brk)) {
        try {
          unlinkSync(brk);
        } catch {
          /* raced */
        }
      } else {
        return;
      }
    }
  }
  if (bfd === undefined) return;
  try {
    if (stale(lockPath)) unlinkSync(lockPath);
  } finally {
    closeSync(bfd);
    try {
      unlinkSync(brk);
    } catch {
      /* harmless */
    }
  }
}

export function withFileLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true }); // N-17: fresh dir
  const lockPath = `${path}.lock`;
  const token = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx"); // O_EXCL — atomic acquire
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (stale(lockPath)) {
        breakLock(lockPath);
      }
      // N-52: after a break attempt fall through to sleep+deadline —
      // a crashed breaker's fresh .break must not hot-spin the loop.
      if (Date.now() > deadline) {
        throw new Error(
          `json store lock ${lockPath}: acquisition timed out (writer deadlock or stolen lock)`,
        );
      }
      spinSleep(SPIN_MS);
      continue;
    }
    let written = false;
    try {
      writeFileSync(fd, token);
      written = true;
      return fn();
    } finally {
      closeSync(fd);
      // N-40/N-52: unlink ONLY when OUR write threw (we own this fd —
      // the file is ours regardless of contents incl. partial junk).
      // Any other content belongs to a successor whose wx landed after
      // a stale-break; their token must never be deleted here.
      try {
        if (!written || readFileSync(lockPath, "utf8") === token) {
          unlinkSync(lockPath);
        }
      } catch {
        /* already gone — stale-broken; harmless */
      }
    }
  }
}
