/**
 * SLICE-181-2: refund ledger for self-settled refusals (D-181-3).
 * SLICE-282-4: Prisma-backed store + recon lookup + needs_enrichment.
 *
 * Arc self-settle ("eip3009-client-broadcast") payments land on-chain at
 * verify time, so an honest refusal can no longer withhold settlement —
 * the money must be returned. Every self-settled refusal is recorded as a
 * RefundRecord ("pending" | "sent" | "failed"); tryAutoRefund attempts the
 * treasury→payer USDC transfer only behind REFUND_AUTO_ENABLED.
 *
 * Pending records are the manual-ops queue — never silently dropped.
 *
 * Storage (282-4, Q13/Q14): the receipt-pull path needs DB-level
 * uniqueness on (network,payer,nonce) — impossible on the json file.
 * `createPrismaRefundLog` wraps refund_records (one table, explicit
 * state transitions: needs_enrichment → pending → sent|failed — C12);
 * json/memory stay for local dev (DATABASE_ENABLED=off) and the
 * legacy eaas path. Coexistence decision (slice landmine): historical
 * .data/refunds.json rows are NOT migrated — they remain a parallel
 * ops queue that lookupByPaymentIdentity can still answer from by
 * paymentTx (self-settle nonce IS the txHash).
 *
 * All log methods are async — a Prisma impl cannot pretend otherwise;
 * honest durability beats a sync facade that silently drops writes.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "@agentbadge/passport/logger";
import type {
  RefundRecordRow,
  RefundRecordStore,
} from "@agentbadge/database";

export type RefundStatus =
  | "needs_enrichment"
  | "pending"
  | "sent"
  | "failed";

export interface RefundRecord {
  id: string;
  payer: `0x${string}`;
  amountAtomic: string;
  /** The client's already-settled payment tx we are refunding. */
  paymentTx: string;
  /** Treasury → payer refund tx once sent. */
  refundTx?: string;
  /** needs_enrichment = recon row awaiting chain evidence — NEVER sendable (C13). */
  status: RefundStatus;
  reason: string;
  createdAt: string;
  /** 282-4 keyed recon identity (C17); absent on legacy rows. */
  network?: string | null;
  nonce?: string | null;
  asset?: string | null;
  source?: "existing" | "receipt_pull";
}

export interface RefundLog {
  get(id: string): Promise<RefundRecord | undefined>;
  /** Returns the canonical stored record — on a keyed conflict the
   *  EXISTING row (create-or-get idempotency, C11). */
  put(r: RefundRecord): Promise<RefundRecord>;
  list(): Promise<RefundRecord[]>;
}

export function createMemoryRefundLog(): RefundLog {
  const map = new Map<string, RefundRecord>();
  return {
    get: async (id) => map.get(id),
    put: async (r) => {
      map.set(r.id, r);
      return r;
    },
    list: async () => [...map.values()],
  };
}

export function createJsonRefundLog(file: string): RefundLog {
  const mem = createMemoryRefundLog();
  if (existsSync(file)) {
    try {
      for (const r of JSON.parse(readFileSync(file, "utf8")) as RefundRecord[]) {
        void mem.put(r);
      }
    } catch {
      /* corrupt → start empty */
    }
  }
  const flush = async () => {
    const rows = await mem.list();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(rows, null, 2));
  };
  return {
    get: (id) => mem.get(id),
    put: async (r) => {
      await mem.put(r);
      await flush();
      return r;
    },
    list: () => mem.list(),
  };
}

// ---------- Prisma-backed store (282-4) ----------

function rowToRecord(row: RefundRecordRow): RefundRecord {
  return {
    id: row.id,
    payer: row.payer as `0x${string}`,
    // needs_enrichment rows legitimately carry nulls — surfaced as
    // empty strings, never invented values (C13).
    amountAtomic: row.amountAtomic ?? "",
    paymentTx: row.paymentTx ?? "",
    ...(row.refundTx ? { refundTx: row.refundTx } : {}),
    status: row.state,
    reason: row.reason,
    createdAt: row.createdAt ?? "",
    network: row.network,
    nonce: row.nonce,
    asset: row.asset,
    source: row.source,
  };
}

const ALL_STATES = [
  "needs_enrichment",
  "pending",
  "sent",
  "failed",
] as const;

/** RefundLog over refund_records — keyed create-or-get (Q13/C11). */
export function createPrismaRefundLog(store: RefundRecordStore): RefundLog {
  return {
    get: async (id) => {
      const row = await store.getById(id);
      return row ? rowToRecord(row) : undefined;
    },
    put: async (r) => {
      const { row } = await store.createOrGet({
        id: r.id,
        network: r.network ?? null,
        payer: r.payer,
        nonce: r.nonce ?? null,
        amountAtomic: r.amountAtomic || null,
        asset: r.asset ?? null,
        paymentTx: r.paymentTx || null,
        refundTx: r.refundTx ?? null,
        state: r.status,
        reason: r.reason,
        source: r.source ?? "existing",
      });
      return rowToRecord(row);
    },
    list: async () => {
      const rows = (
        await Promise.all(ALL_STATES.map((s) => store.listByState(s)))
      ).flat();
      return rows.map(rowToRecord);
    },
  };
}

/** Pull refused-branch lookup (R2): the same payment identity
 *  (network,payer,nonce) must resolve to ONE refund story — a keyed
 *  recon record, else a legacy json row whose paymentTx matches the
 *  nonce (self-settle nonce IS the txHash; exact-rail nonces can never
 *  hit that branch — they carry no charge to refund). */
export async function lookupByPaymentIdentity(args: {
  store: RefundRecordStore;
  /** Legacy json/memory log — optional coexist path (slice landmine). */
  legacy?: RefundLog;
  network: string;
  payer: string;
  nonce: string;
}): Promise<
  | { kind: "recon"; row: RefundRecordRow }
  | { kind: "legacy"; record: RefundRecord }
  | null
> {
  const row = await args.store.getByKey(args.network, args.payer, args.nonce);
  if (row) return { kind: "recon", row };
  if (args.legacy) {
    const hit = (await args.legacy.list()).find(
      (r) =>
        (r.network === args.network &&
          r.payer === args.payer &&
          r.nonce === args.nonce) ||
        (r.payer === args.payer && r.paymentTx === args.nonce),
    );
    if (hit) return { kind: "legacy", record: hit };
  }
  return null;
}

export interface RefundServiceDeps {
  log: RefundLog;
  /** REFUND_AUTO_ENABLED resolver — live read so tests/env flip it. */
  autoEnabled: () => boolean;
  /** Treasury → payer USDC transfer; absent = manual-refund mode. */
  send?: (rec: RefundRecord) => Promise<`0x${string}`>;
  now?: () => number;
}

export interface RefundService {
  recordRefund(
    r: Omit<RefundRecord, "id" | "status" | "createdAt">,
  ): Promise<RefundRecord>;
  /**
   * Attempt the on-chain refund when REFUND_AUTO_ENABLED and a sender is
   * configured; resolves to the (possibly updated) record. Never throws —
   * failures land as status:"failed" for manual retry. needs_enrichment
   * records are recon debt, not sendable ops (C13) — always a no-op.
   */
  tryAutoRefund(rec: RefundRecord): Promise<RefundRecord>;
}

export function createRefundService(deps: RefundServiceDeps): RefundService {
  let seq = 0;
  return {
    async recordRefund(r) {
      const rec: RefundRecord = {
        ...r,
        id: `rf_${Date.now().toString(36)}_${(seq++).toString(36)}`,
        status: "pending",
        createdAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
      };
      const stored = await deps.log.put(rec);
      logger.warn("refund recorded", {
        id: stored.id,
        payer: stored.payer,
        amountAtomic: stored.amountAtomic,
        paymentTx: stored.paymentTx,
        reason: stored.reason,
      });
      return stored;
    },

    async tryAutoRefund(rec) {
      if (
        !deps.autoEnabled() ||
        !deps.send ||
        rec.status === "sent" ||
        rec.status === "needs_enrichment"
      ) {
        return rec;
      }
      try {
        const refundTx = await deps.send(rec);
        const updated: RefundRecord = { ...rec, status: "sent", refundTx };
        await deps.log.put(updated);
        return updated;
      } catch (e) {
        const updated: RefundRecord = { ...rec, status: "failed" };
        await deps.log.put(updated);
        logger.error("auto-refund failed — manual retry needed", {
          id: rec.id,
          paymentTx: rec.paymentTx,
          err: e instanceof Error ? e.message : String(e),
        });
        return updated;
      }
    },
  };
}
