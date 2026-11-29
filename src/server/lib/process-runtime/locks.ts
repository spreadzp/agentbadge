/**
 * SLICE-245-3 (EPIC-245, D-245-Q4): withProcessLock — keyed in-memory
 * serialization per processInstanceId. Generalized from withHopLock
 * (econ-ledger/supply-chain/state.ts, audit C-1): command dispatch on
 * one instance is strictly serial, instances stay parallel.
 *
 * Single-process scope (D-199-7 caveat): a multi-instance deploy must
 * upgrade to pg_advisory_xact_lock — the journal leases degrade
 * gracefully but cannot fence two live writers across processes.
 */
const processLocks = new Map<string, Promise<void>>();

export async function withProcessLock<T>(
  processInstanceId: string,
  fn: () => Promise<T>,
): Promise<T> {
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
  try {
    return await fn();
  } finally {
    release();
    if (processLocks.get(processInstanceId) === tail) {
      processLocks.delete(processInstanceId);
    }
  }
}
