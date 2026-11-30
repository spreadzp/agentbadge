// EPIC-245 R5 (M-6): single-runner advisory lock — split from
// background.ts for the max-lines limit (same module; background.ts
// calls superviseRunnerLock when PROCESS_RUNTIME singleRunner is set).

import {
  startProcessSweeper,
  stopProcessSweeper,
} from "../lib/process-runtime/sweeper";

/** The session-scoped advisory key — pg splits a bigint lock key
 *  into (classid, objid) = (high32, low32). */
const RUNNER_LOCK_KEY = 0x245_001;
const RUNNER_LOCK_CLASS = Math.floor(RUNNER_LOCK_KEY / 2 ** 32);
const RUNNER_LOCK_OBJ = RUNNER_LOCK_KEY % 2 ** 32;

/** client.end can hang on a half-dead socket — bound it (R5 M-6).
 *  The timeout must be a real Promise (R6 nit): racing against a
 *  bare Timeout object resolved instantly and let end() float
 *  unawaited. */
const endBounded = (client: { end: () => Promise<void> }): Promise<void> => {
  const t = new Promise<"timeout">((r) => {
    const h = setTimeout(() => r("timeout"), 5_000);
    if (typeof h.unref === "function") h.unref();
  });
  return Promise.race([client.end().then(() => "ended" as const), t]).then(
    () => undefined,
    () => undefined,
  );
};

/**
 * R2 H-5 + R3 M-3 + R4 M-3 + R5 M-6: single-runner lock —
 * `pg_try_advisory_lock` on a fixed key over a DEDICATED connection
 * (session-scoped: pooled queries can't hold it; the lock
 * auto-releases when this process dies). Liveness is watched with a
 * QUERY-TIMEOUT-bounded pg_locks probe — SELECT 1 only proved the
 * socket was alive, not that OUR session still holds the lock; a
 * silently-reassigned advisory lock left two replicas draining.
 * `lost` resolves the moment the lock drops so the caller can stop
 * draining and re-acquire.
 */
async function holdRunnerLock(): Promise<{
  held: boolean;
  lost: Promise<void>;
}> {
  const url = process.env.DATABASE_URL;
  // Fail-closed (R3 M-3): without Postgres there is no lock to
  // hold — claiming "single" on a shared deployment would be a lie.
  if (!url) return { held: false, lost: Promise.resolve() };
  const { Client } = await import("pg");
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    // A hung probe must report as lost, not wait forever (R4 M-3).
    query_timeout: 15_000,
  });
  try {
    await client.connect();
    const r = await client.query<{ got: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS got",
      [RUNNER_LOCK_KEY],
    );
    if (r.rows[0]?.got !== true) {
      await endBounded(client);
      return { held: false, lost: Promise.resolve() };
    }
  } catch (e) {
    await endBounded(client);
    console.warn("[process-runtime] SINGLE_RUNNER lock probe failed:", e);
    return { held: false, lost: Promise.resolve() };
  }
  let resolveLost!: () => void;
  const lost = new Promise<void>((r) => {
    resolveLost = r;
  });
  let lostFired = false;
  const lostOnce = (why: string) => {
    if (lostFired) return;
    lostFired = true;
    clearInterval(probe);
    console.warn(`[process-runtime] runner-lock lost (${why})`);
    void endBounded(client);
    resolveLost();
  };
  // A dead connection drops the advisory lock server-side — probe
  // pg_locks for OUR session still holding it (R5 M-6) and hand off
  // instead of draining without the guard (R3 M-3).
  const probe = setInterval(() => {
    client
      .query<{ held: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM pg_locks
           WHERE locktype = 'advisory'
             AND pid = pg_backend_pid()
             AND classid = $1 AND objid = $2
         ) AS held`,
        [RUNNER_LOCK_CLASS, RUNNER_LOCK_OBJ],
      )
      .then((r) => {
        if (r.rows[0]?.held !== true) lostOnce("lock no longer held");
      })
      .catch(() => lostOnce("probe failed"));
  }, 30_000);
  if (typeof probe.unref === "function") probe.unref();
  client.on("error", (e) => lostOnce(e.message));
  return { held: true, lost };
}

/**
 * Single-runner supervision (R4 audit M-3): hold the advisory lock
 * while it is available, drain only while held, and RE-ACQUIRE after
 * a loss — a dead holder used to leave this replica idle until
 * restart. Jittered backoff keeps standbys from stampeding the lock
 * when a holder dies. An in-flight tick may still drain briefly
 * post-loss — bounded by per-row claim CAS (a second holder can
 * never share a lease token), documented residual.
 */
export function superviseRunnerLock(
  deps: Parameters<typeof startProcessSweeper>[0],
): void {
  const sleep = (ms: number) =>
    new Promise((r) => setTimeout(r, ms));
  void (async () => {
    for (;;) {
      const h = await holdRunnerLock();
      if (!h.held) {
        // Someone else runs the sweeper — stand by and retry.
        await sleep(15_000 + Math.random() * 15_000);
        continue;
      }
      // R5 M-6: the sweep loop checks the flag between rows — a lock
      // loss mid-tick halts the drain instead of finishing a batch we
      // no longer own.
      let lockLost = false;
      void h.lost.then(() => {
        lockLost = true;
      });
      startProcessSweeper({ ...deps, halt: () => lockLost });
      await h.lost;
      console.warn(
        "[process-runtime] SINGLE_RUNNER: advisory lock lost — stopping sweeper, re-acquiring",
      );
      await stopProcessSweeper();
      await sleep(5_000 + Math.random() * 10_000);
    }
  })().catch((e) => {
    console.error("[process-runtime] runner-lock supervision died:", e);
  });
}
