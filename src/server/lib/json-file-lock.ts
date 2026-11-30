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
 * A lock is stale when older than STALE_MS OR its holder pid is dead;
 * breaking renames it aside atomically (N-23) so two stale-detectors
 * can't both unlink-and-create. Release unlinks only when the file
 * still carries OUR token — a stalled holder can't delete a successor.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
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
    if (Date.now() - statSync(lockPath).mtimeMs > STALE_MS) return true;
    const pid = Number(readFileSync(lockPath, "utf8").split(".")[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false; // holder alive
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "EPERM";
    }
  } catch {
    return false; // vanished between calls — the retry loop handles it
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
        try {
          renameSync(
            lockPath,
            `${lockPath}.${process.pid}.${Date.now()}.stale`,
          );
        } catch {
          /* raced with another breaker — retry either way */
        }
        continue;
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
      writeFileSync(fd, token);
      return fn();
    } finally {
      closeSync(fd);
      try {
        if (readFileSync(lockPath, "utf8") === token) unlinkSync(lockPath);
      } catch {
        /* already gone — a stale-break renamed it aside; harmless */
      }
    }
  }
}
