/**
 * SLICE-245-5 (EPIC-245, D-245-Q7): durable-wake sweeper — the single
 * mechanism behind retry, timeout and wait.
 *
 *   sweepOnce:  listPending(scheduledAt<=now)     → resumeCommand
 *               listExpiredLeases(leaseUntil<now) → retry (backoff)
 *                                                 or FAILED @ maxAttempts
 *   startProcessSweeper: setInterval(PROCESS_SWEEP_INTERVAL_MS) +
 *                        running-guard + unref (lesson N-7/225)
 *
 * Restart-safety is a property of the journal, not the timer: a due
 * PENDING row is re-driven verbatim (payload = the whole command), a
 * crashed RUNNING lease is rescheduled attempt+1 — after a restart the
 * first tick drains whatever the crash left behind. Single-instance
 * contract: withProcessLock + fenced claim serialize against dispatch
 * within this process; multi-replica needs a distributed lease (D-199-7).
 *
 * Heartbeat = logs only — the journal is technical state and is never
 * written into econ-events (ADR-03).
 */
import { parseExecutionCommand } from "./commands";
import { resumeCommand, type DispatchDeps } from "./dispatch";
import { isProcessLocked, withProcessLock } from "./locks";
import { isMoneyRow, tally } from "./sweeper-legs";
import type { JournalEntryView } from "./ports";

/** Global attempt cap for lease recovery (board MAX_ATTEMPTS precedent). */
export const SWEEP_MAX_ATTEMPTS = 8;
export const SWEEP_RETRY_BASE_MS = 5_000;
export const SWEEP_RETRY_CAP_MS = 300_000;
export const SWEEP_ROW_LIMIT = 100;

export interface SweeperDeps extends DispatchDeps {
  /** Attempt cap for lease recovery — global default v1 (workflow-level
   *  override is a later slice; recorded in decisions). */
  maxAttempts?: number;
  retryBaseMs?: number;
  retryCapMs?: number;
  /** Rows per leg per tick. */
  limit?: number;
  /** Timer seams — tests inject fakes to assert unref + guard. */
  setIntervalImpl?: (
    cb: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalImpl?: (t: ReturnType<typeof setInterval>) => void;
  /**
   * Liveness seam (R5 M-6): a runner-lock supervisor sets this — when
   * the advisory lock is lost mid-tick the drain stops BETWEEN rows
   * instead of finishing a batch it no longer owns.
   */
  halt?: () => boolean;
  log?: (msg: string) => void;
}

export interface SweepResult {
  /** PENDING rows found due this tick. */
  due: number;
  /** Due rows driven to a terminal state (DONE/FAILED/DENIED). */
  dispatched: number;
  /** Due rows that re-deferred (wait not ready, approval pending). */
  deferred: number;
  /** Claim lost / still in flight — honest no-op. */
  skipped: number;
  /** Expired leases rescheduled for retry (attempt+1, backoff). */
  recovered: number;
  /** Terminal failures: max attempts or unparsable row payload. */
  failed: number;
  errors: string[];
}

export function backoffMs(
  attempt: number,
  baseMs = SWEEP_RETRY_BASE_MS,
  capMs = SWEEP_RETRY_CAP_MS,
): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

const bound = (s: unknown, n = 120): string => String(s).slice(0, n);

/** One drain pass over the journal. Errors are per-row, never fatal. */
export async function sweepOnce(deps: SweeperDeps): Promise<SweepResult> {
  const now = deps.now ?? Date.now;
  const journal = deps.journal;
  const limit = deps.limit ?? SWEEP_ROW_LIMIT;
  const res: SweepResult = {
    due: 0, dispatched: 0, deferred: 0, skipped: 0,
    recovered: 0, failed: 0, errors: [],
  };

  // ── leg 1: due wakeups — PENDING with scheduledAt unset or <= now.
  const due = await journal.listPending(now(), { limit });
  for (const row of due) {
    // Runner-lock lost mid-tick (R5 M-6): stop draining rows we no
    // longer own — the in-flight row finishes, the rest stay due.
    if (deps.halt?.()) break;
    res.due++;
    try {
      // This process still owns the instance (a live dispatch holds
      // the lock) — skip rather than queue behind it (audit M-4
      // head-of-line; the row stays due for the next tick).
      if (isProcessLocked(row.processInstanceId)) {
        res.skipped++;
        continue;
      }
      const parsed = parseExecutionCommand(row.payload);
      // A stored row must name the command it carries — the payload's
      // command fields must equal the row's columns, not just its id
      // (R2 nit: a corrupt binding would resume under the wrong pid).
      const corrupt =
        !parsed.ok ||
        parsed.command.commandId !== row.commandId ||
        parsed.command.processInstanceId !== row.processInstanceId ||
        parsed.command.stepId !== row.stepId ||
        parsed.command.kind !== row.kind;
      if (corrupt) {
        // A row that can never re-parse would re-loop forever — land
        // CANCELLED, matching the claim path's COMMAND_ROW_MISMATCH
        // (R6 M-9): a corrupt row is not a step FAILURE — FAILED
        // would halt the step and become a malformed retry source,
        // stranding it. Claim under the instance lock so the pass
        // can't race a live dispatch on the same pid (M-11).
        const reasonCode = !parsed.ok
          ? "COMMAND_UNPARSABLE"
          : "COMMAND_ID_MISMATCH";
        const message = !parsed.ok
          ? parsed.rejection.message
          : `payload fields ≠ row ${row.commandId} columns`;
        await withProcessLock(row.processInstanceId, async () => {
          const lease = { owner: "sweeper", untilMs: now() + (deps.leaseMs ?? 30_000) };
          if (await journal.claim(row.commandId, lease)) {
            await journal.complete(row.commandId, {
              status: "CANCELLED",
              result: { reasonCode, message },
              lastError: `${reasonCode}: ${bound(message)}`,
            }, lease);
          }
        });
        res.failed++;
        continue;
      }
      const out = await resumeCommand(parsed.command, {
        ...deps,
        leaseOwner: deps.leaseOwner ?? "sweeper",
      });
      tally(out, res);
    } catch (e) {
      res.errors.push(`${row.commandId}: ${bound(e)}`);
    }
  }

  // ── leg 2: lease recovery — RUNNING rows whose lease expired.
  // Every write CASes on the row's OBSERVED lease (R2 H-5): a racing
  // replica's recovery or a landed completion matches 0 rows.
  const expired = await journal.listExpiredLeases(now(), { limit });
  const max = deps.maxAttempts ?? SWEEP_MAX_ATTEMPTS;
  for (const row of expired) {
    if (deps.halt?.()) break;
    try {
      // Never reschedule a row whose executor is still live in THIS
      // process (audit C-2): the lock is held here, the row will
      // complete or the process dies — recovery is not ours to make.
      if (isProcessLocked(row.processInstanceId)) {
        res.skipped++;
        continue;
      }
      if (row.leaseOwner === null || row.leaseUntilMs === null) {
        res.skipped++;
        continue; // RUNNING without a lease is not ours to recover
      }
      const observed = { owner: row.leaseOwner, untilMs: row.leaseUntilMs };
      const money = await isMoneyRow(row, deps);
      if (row.attempt >= max) {
        // Money rows mark NEEDS_RECONCILE (R2 H-2): the effect may
        // have committed onchain — an operator reconciles the ledger,
        // the journal never claims a clean failure.
        const reasonCode = money
          ? "NEEDS_RECONCILE"
          : "LEASE_EXPIRED_MAX_ATTEMPTS";
        await journal.recoverExpiredComplete(row.commandId, {
          status: "FAILED",
          result: {
            reasonCode,
            needsReconcile: money,
            message: `attempt ${row.attempt}/${max} — lease expired`,
          },
          lastError: `${reasonCode}: attempt ${row.attempt}/${max}`,
        }, observed);
        res.failed++;
        continue;
      }
      const wake =
        now() +
        backoffMs(row.attempt, deps.retryBaseMs, deps.retryCapMs);
      const r = await journal.recoverExpiredReschedule(row.commandId, {
        incrementAttempt: true,
        // No incrementEffectAttempt (R5 M-5): the pre-executor
        // markEffectBound write is now the authoritative counter —
        // a row that expired mid-checks never reached the domain
        // call, and one that expired mid-call already carries the
        // marker. Bumping here would double-count.
        scheduledAtMs: wake,
        lastError: money ? "NEEDS_RECONCILE: retry" : "lease_expired",
      }, observed);
      if (r) res.recovered++;
      else res.skipped++;
    } catch (e) {
      res.errors.push(`${row.commandId}: ${bound(e)}`);
    }
  }
  return res;
}

// ---------- timer wrapper ----------

let _timer: ReturnType<typeof setInterval> | null = null;
let _running = false;
let _inflight: Promise<unknown> | null = null;

/**
 * startProcessSweeper — interval drain behind PROCESS_RUNTIME_ENABLED.
 * `running` guard blocks re-entrancy; `unref` keeps the event loop
 * free to exit (lesson N-7/225); a failing tick logs, never kills.
 */
export function startProcessSweeper(
  deps: SweeperDeps & { intervalMs?: number; enabled?: boolean },
): void {
  // Explicit opt-in (245-9 audit M-11): absent flag must not start
  // the drain — wiring passes enabled: PROCESS_RUNTIME_ENABLED.
  if (deps.enabled !== true) return;
  if (_timer) {
    (deps.log ?? console.warn)("[process-sweeper] already running");
    return;
  }
  const intervalMs = deps.intervalMs ?? 30_000;
  const log = deps.log ?? console.warn;
  const setIv = deps.setIntervalImpl ?? setInterval;
  _timer = setIv(() => {
    if (_running) return;
    _running = true;
    _inflight = sweepOnce(deps)
      .then((r) => {
        if (r.errors.length) log(`[process-sweeper] errors: ${r.errors.join(" | ")}`);
      })
      .catch((e) => log(`[process-sweeper] sweep error: ${bound(e)}`))
      .finally(() => {
        _running = false;
        _inflight = null;
      });
  }, intervalMs);
  if (typeof _timer?.unref === "function") _timer.unref();
  log(`[process-sweeper] started intervalMs=${intervalMs}`);
}

/** Stop the timer AND wait out a sweep already in flight (R2 nit). */
export async function stopProcessSweeper(
  clearIv: (t: ReturnType<typeof setInterval>) => void = clearInterval,
): Promise<void> {
  if (_timer) {
    clearIv(_timer);
    _timer = null;
  }
  const running = _inflight;
  _running = false;
  if (running) {
    try {
      await running;
    } catch {
      /* logged inside the tick already */
    }
  }
}

/** Test seam — reset module state between cases. */
export function resetProcessSweeperForTests(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("resetProcessSweeperForTests is a test seam (R2 M-7)");
  }
  _timer = null;
  _running = false;
  _inflight = null;
}

export type { JournalEntryView };
