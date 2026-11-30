// SLICE-155-12: Postgres-backed AnchorStore — mirror + write-behind.
// Same Map semantics as createMemoryAnchorStore; patch merges into the
// mirror and persists the patched row (status/attempts/txHash/…).

import type { EaasAnchorRepository } from "@agentbadge/database";
import { assertAnchorable, assertNoAnchoredRegression, assertRowShape } from "./anchor-store";
import type { Hex } from "viem";

import { DbWriteBehind } from "../db-mirror";
import type { AnchorRecord, AnchorStore } from "./anchor";

/** Repo payload column type (JsonValue) — avoids importing codec-types. */
type RepoPayload = Parameters<EaasAnchorRepository["put"]>[0]["payload"];

export interface DbAnchorStore extends AnchorStore {
  ready(): Promise<void>;
  flush(): Promise<void>;
}

/** Postgres anchor store — null when repo absent (DATABASE_ENABLED off). */
export function createDbAnchorStore(
  repo: EaasAnchorRepository | null | undefined,
): DbAnchorStore | null {
  if (!repo) return null;
  const map = new Map<Hex, AnchorRecord>();

  const wb = new DbWriteBehind("eaas.anchors", async () => {
    const rows = await repo.list();
    for (const r of rows) {
      const rec = r.payload as unknown as AnchorRecord;
      map.set(rec.verdictId, rec);
    }
  });

  const persist = (r: AnchorRecord) =>
    wb.enqueue(() =>
      repo.put({
        verdictId: r.verdictId,
        memoId: r.memoId,
        artifactHash: r.artifactHash,
        status: r.status,
        attempts: r.attempts,
        txHash: r.txHash ?? null,
        blockNumber: r.blockNumber ?? null,
        lastError: r.lastError ?? null,
        payload: r as unknown as RepoPayload,
      }),
    );

  return {
    ready: () => wb.ready(),
    flush: () => wb.flush(),
    get: (id) => { const r = map.get(id); return r ? { ...r } : undefined; },
    put(r) {
      // N-53: the DB store enforces the same invariants as the JSON
      // and memory stores — a regression can't ride repo upserts.
      assertRowShape(r);
      assertAnchorable(r);
      const cur = map.get(r.verdictId);
      if (cur) assertNoAnchoredRegression(cur, r);
      map.set(r.verdictId, r);
      persist(r);
    },
    // N-46: in-process atomic — the cache map is the SoT; a present
    // row is never reset by a racing enqueue.
    putIfAbsent(r) {
      if (map.has(r.verdictId)) return false;
      assertRowShape(r);
      assertAnchorable(r);
      map.set(r.verdictId, r);
      persist(r);
      return true;
    },
    patch(id, patch) {
      const cur = map.get(id);
      // N-53: missing row throws like every other store (silent no-op
      // hid the row-lost-mid-send path).
      if (!cur) throw new Error(`anchor record ${id}: patch on missing row`);
      const merged: AnchorRecord = { ...cur, ...patch, verdictId: id };
      assertRowShape(merged);
      assertAnchorable(merged);
      assertNoAnchoredRegression(cur, merged);
      map.set(id, merged);
      persist(merged);
    },
    list: () => [...map.values()].map((r) => ({ ...r })),
    getByTxHash(txHash: string) {
      const h = txHash.toLowerCase();
      for (const r of map.values()) {
        if (r.txHash?.toLowerCase() === h) return r;
      }
      return undefined;
    },
    getByMemoId(memoId: Hex) {
      const h = memoId.toLowerCase();
      for (const r of map.values()) {
        if (r.memoId.toLowerCase() === h) return r;
      }
      return undefined;
    },
  };
}
