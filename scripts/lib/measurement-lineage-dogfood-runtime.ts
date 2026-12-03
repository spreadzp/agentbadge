/** Runtime plumbing helpers for the SLICE-240-5 measurement dogfood. */
import { createDatabase, type Database } from "@agentbadge/database";
import { getConfig } from "../../src/config/env";
import { SHIPMENT_SOURCE } from "../../src/server/lib/econ-ledger/supply-chain/state";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import type { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";
import type { CommitmentAnchorStore } from "../../src/server/lib/process/commitment/anchor-store";
import { fail } from "./measurement-lineage-dogfood-common";

export function loadDatabaseForRun(local: boolean): { db: Database; mode: string } {
  if (local) return { db: createDatabase({ enabled: false }), mode: "in-memory" };
  const section = getConfig().database;
  if (!section?.enabled || !section.url) {
    fail("live mode requires DATABASE_ENABLED=true and DATABASE_URL — asset lineage must persist");
  }
  return {
    db: createDatabase({ enabled: true, url: section.url }),
    mode: "postgres",
  };
}

export async function eventByKey(db: Database, sourceId: string, seq: number): Promise<EconomicEventLike> {
  const key = `ev:${SHIPMENT_SOURCE}:${sourceId}:${seq}`;
  const row = await db.econLedger.getByKey(key);
  if (!row) throw new Error(`missing ledger event ${key}`);
  return row.event as EconomicEventLike;
}

export const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

export async function waitAnchored(
  anchorer: ReturnType<typeof createCommitmentAnchorer>,
  anchors: CommitmentAnchorStore,
  commitmentId: string,
  local: boolean,
): Promise<NonNullable<ReturnType<CommitmentAnchorStore["get"]>>> {
  const started = Date.now();
  let row = anchors.get(commitmentId);
  if (row && row.status === "pending" && row.attempts > 0) {
    await anchorer.retry(commitmentId);
  }
  while (Date.now() - started < (local ? 10_000 : 90_000)) {
    row = anchors.get(commitmentId);
    if (row?.status === "anchored") return row;
    if (row?.status === "failed_final") throw new Error(`anchor failed_final: ${row.lastError}`);
    await new Promise((resolve) => setTimeout(resolve, local ? 100 : 2_000));
  }
  throw new Error(`anchor timeout — status=${row?.status ?? "no row"}`);
}
