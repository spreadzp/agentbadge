/**
 * SLICE-245-3 (EPIC-245, D-245-Q4): withProcessLock — keyed in-memory
 * serialization per processInstanceId. Generalized from withHopLock
 * (econ-ledger/supply-chain/state.ts, audit C-1): command dispatch on
 * one instance is strictly serial, instances stay parallel.
 *
 * 245-9 (audit M-4): reentrancy detection — an executor that calls
 * dispatch for its own instance would deadlock on its own lock; the
 * AsyncLocalStorage-held key set turns that into a bounded throw.
 * isProcessLocked lets the sweeper skip rows this process still owns
 * (audit C-2: never reschedule a lease whose executor is live HERE).
 *
 * Single-process scope (D-199-7 caveat): a multi-instance deploy must
 * upgrade to pg_advisory_xact_lock — the journal leases degrade
 * gracefully but cannot fence two live writers across processes.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const processLocks = new Map<string, Promise<void>>();

/** Instance ids this async chain already holds — reentrancy sentinel. */
const held = new AsyncLocalStorage<Set<string>>();

/**
 * Pids with a lock holder ACTIVELY executing right now (R4 audit
 * M-11): queued waiters must not count — a busy instance with a deep
 * queue would otherwise read as "locked" forever and the sweeper
 * would never recover its expired leases.
 */
const activelyHeld = new Set<string>();

export class ProcessLockReentrancyError extends Error {
  constructor(processInstanceId: string) {
    super(
      `reentrant process lock on ${processInstanceId} — ` +
        `an executor must not dispatch into its own instance`,
    );
    this.name = "ProcessLockReentrancyError";
  }
}

/** True only while a holder EXECUTES on this instance — queued
 *  waiters don't count (R4 M-11): the sweeper must still recover
 *  expired leases on a busy pid. */
export const isProcessLocked = (processInstanceId: string): boolean =>
  activelyHeld.has(processInstanceId);

export async function withProcessLock<T>(
  processInstanceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const store = held.getStore();
  if (store?.has(processInstanceId)) {
    throw new ProcessLockReentrancyError(processInstanceId);
  }
  const run = () => withLockHeld(processInstanceId, fn);
  return store ? run() : held.run(new Set(), run);
}

async function withLockHeld<T>(
  processInstanceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const store = held.getStore()!;
  store.add(processInstanceId);
  const prev = processLocks.get(processInstanceId) ?? Promise.resolve();
  let release!: () => void;
  const cur = new Promise<void>((r) => {
    release = r;
  });
  // Store the tail we compare against in finally — comparing to `cur`
  // never matched, so entries leaked per key (re-audit N-1).
  const tail = prev.then(() => cur);
  processLocks.set(processInstanceId, tail);
  await prev;
  activelyHeld.add(processInstanceId);
  try {
    return await fn();
  } finally {
    activelyHeld.delete(processInstanceId);
    release();
    store.delete(processInstanceId);
    if (processLocks.get(processInstanceId) === tail) {
      processLocks.delete(processInstanceId);
    }
  }
}
