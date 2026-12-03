// SLICE-234-48: Postgres-backed SpendLedger extracted from ledger.ts
// (300-line guard). Write-through + fail-closed: every method awaits
// the DB call before returning, errors propagate to the payment path.

import type { SpendLedgerRepository } from "@agentbadge/database";

import type { SpendEntry, SpendLedger, SpendState } from "./ledger";

/** Repo insert payload column type (JsonValue) — avoids importing
 *  prisma codec-types transitively. */
type RepoPayload = Parameters<SpendLedgerRepository["append"]>[0]["payload"];

type SpendEventRow = Awaited<
  ReturnType<SpendLedgerRepository["listByWallet"]>
>[number];

/** Overlay current typed columns onto the insert-time payload snapshot. */
function spendRowToEntry(r: SpendEventRow): SpendEntry {
  const payload = r.payload as unknown as SpendEntry;
  return {
    ...payload,
    state: r.state as SpendState,
    ...(r.txHash ? { txHash: r.txHash as `0x${string}` } : {}),
    ...(r.sourceChain ? { sourceChain: r.sourceChain } : {}),
    ...(r.venueId ? { venueId: r.venueId } : {}),
    ...(r.denialReason ? { denialReason: r.denialReason } : {}),
  };
}

/**
 * SLICE-155-11: Postgres-backed ledger over SpendLedgerRepository.
 * Write-through + fail-closed by construction: every method awaits the
 * DB call before returning, errors propagate to the payment path.
 */
export function createDbSpendLedger(repo: SpendLedgerRepository): SpendLedger {
  return {
    name: "db",
    async insert(entry) {
      await repo.append({
        id: entry.id,
        wallet: entry.wallet,
        venueId: entry.venueId ?? null,
        kind: entry.kind,
        amountUsd: entry.amountUsd,
        state: entry.state,
        refId: entry.refId,
        txHash: entry.txHash ?? null,
        sourceChain: entry.sourceChain ?? null,
        denialReason: entry.denialReason ?? null,
        at: entry.at,
        payload: entry as unknown as RepoPayload,
      });
    },
    async insertIfAbsent(entry) {
      const payload = {
        id: entry.id,
        wallet: entry.wallet,
        venueId: entry.venueId ?? null,
        kind: entry.kind,
        amountUsd: entry.amountUsd,
        state: entry.state,
        refId: entry.refId,
        txHash: entry.txHash ?? null,
        sourceChain: entry.sourceChain ?? null,
        denialReason: entry.denialReason ?? null,
        at: entry.at,
        payload: entry as unknown as RepoPayload,
      };
      try {
        const created = await repo.append(payload);
        return created !== null;
      } catch (err) {
        // check-then-create race inside repo.append: the PK guarantees
        // no duplicate row — a loser create may throw. Read back: row
        // exists → we lost the claim honestly; absent → real failure.
        const rows = await repo.listByWallet(entry.wallet);
        if (rows.some((r) => r.id === entry.id)) return false;
        throw err;
      }
    },
    async get(id, wallet) {
      // repo has no getById — keyed lookups are rare retry paths, so a
      // per-wallet scan is acceptable; the wallet hint is mandatory.
      if (!wallet) {
        throw new Error("db ledger.get requires the wallet scan hint");
      }
      const rows = await repo.listByWallet(wallet);
      const row = rows.find((r) => r.id === id);
      return row ? spendRowToEntry(row) : null;
    },
    async transition(id, to, txHash, sourceChain) {
      return repo.transition(id, to, txHash, sourceChain);
    },
    async listByWallet(wallet) {
      const rows = await repo.listByWallet(wallet);
      return rows.map(spendRowToEntry);
    },
  };
}

