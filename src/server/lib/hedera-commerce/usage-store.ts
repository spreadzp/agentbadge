/** SLICE-283-6: usage record persistence — postgres with memory fallback, same pattern as evidence. */

import { param } from "@agentbadge/database";
import { logger } from "@agentbadge/passport/logger";
import { getDatabase } from "../database";
import type { UsageRecord, UsageStore } from "./metering";

export type { UsageStore } from "./metering";

interface DbRow {
  evidenceRef: string;
  skuId: string;
  payer: string | null;
  paidAmountAtomic: string;
  estimatedUnits: string;
  actualUnits: string | null;
  opCompleted: string;
  discrepancy: string | null;
  recordedAtMs: string;
}

type Db = NonNullable<ReturnType<typeof getDatabase>["db"]>;
// Built query plan — executed through db.runtime().query/execute.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Plan = any;

const txt = (value: string | null | undefined) =>
  param(value ?? null, { codecId: "pg/text@1" });
const i4 = (value: number | null | undefined) =>
  param(value ?? null, { codecId: "pg/int4@1" });

const ROW_SPEC = {
  evidenceRef: "pg/text@1",
  skuId: "pg/text@1",
  payer: "pg/text@1",
  paidAmountAtomic: "pg/text@1",
  estimatedUnits: "pg/text@1",
  actualUnits: "pg/text@1",
  opCompleted: "pg/text@1",
  discrepancy: "pg/text@1",
  recordedAtMs: "pg/text@1",
} as const;

function rowToRecord(row: DbRow): UsageRecord {
  return {
    evidenceRef: row.evidenceRef,
    skuId: row.skuId,
    payer: row.payer,
    paidAmountAtomic: row.paidAmountAtomic,
    estimatedUnits: Number(row.estimatedUnits),
    actualUnits: row.actualUnits == null ? null : Number(row.actualUnits),
    opCompleted: row.opCompleted === "t" || row.opCompleted === "true",
    discrepancy: row.discrepancy ? JSON.parse(row.discrepancy) : null,
    recordedAtMs: row.recordedAtMs,
  };
}

export class PostgresUsageStore implements UsageStore {
  readonly kind = "postgres" as const;
  private readonly initPromise: Promise<void>;

  constructor(private readonly db: Db) {
    this.initPromise = this.ensureSchema();
  }

  ready(): Promise<void> {
    return this.initPromise;
  }

  private async execute(plan: Plan): Promise<number> {
    await this.ready();
    return Number(await this.db.runtime().execute(plan));
  }

  private async query<T>(plan: Plan): Promise<T[]> {
    await this.ready();
    return (await this.db.runtime().query(plan)) as T[];
  }

  /** Hackathon-safe idempotent DDL. Post-hackathon: move into shared database package migrations. */
  private async ensureSchema(): Promise<void> {
    const plan = this.db.raw.sql`CREATE TABLE IF NOT EXISTS "hederaUsageRecords" (
      "evidenceRef" text PRIMARY KEY,
      "skuId" text NOT NULL,
      "payer" text,
      "paidAmountAtomic" text NOT NULL,
      "estimatedUnits" integer NOT NULL,
      "actualUnits" integer,
      "opCompleted" boolean NOT NULL,
      "discrepancy" json,
      "recordedAtMs" text NOT NULL
    )`.affectedCount().build();
    await this.db.runtime().execute(plan);
  }

  async insert(record: UsageRecord): Promise<void> {
    try {
      const discrepancy = record.discrepancy ? JSON.stringify(record.discrepancy) : null;
      const plan = this.db.raw.sql`INSERT INTO "hederaUsageRecords"
        ("evidenceRef","skuId","payer","paidAmountAtomic","estimatedUnits","actualUnits","opCompleted","discrepancy","recordedAtMs")
        VALUES (${record.evidenceRef}, ${record.skuId}, ${txt(record.payer)}, ${record.paidAmountAtomic},
          ${i4(record.estimatedUnits)}, ${i4(record.actualUnits)}, ${record.opCompleted},
          ${txt(discrepancy)}::json, ${record.recordedAtMs})
        ON CONFLICT ("evidenceRef") DO NOTHING`.affectedCount().build();
      await this.execute(plan);
    } catch (error) {
      // Usage metering must never break a settled, already-delivered response.
      logger.error("hedera usage: insert failed", {
        evidenceRef: record.evidenceRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async get(evidenceRef: string): Promise<UsageRecord | null> {
    const plan = this.db.raw.sql`SELECT "evidenceRef","skuId","payer","paidAmountAtomic","estimatedUnits"::text AS "estimatedUnits","actualUnits"::text AS "actualUnits","opCompleted"::text AS "opCompleted","discrepancy"::text AS "discrepancy","recordedAtMs"
      FROM "hederaUsageRecords" WHERE "evidenceRef" = ${evidenceRef} LIMIT 1`
      .returnsRow(ROW_SPEC)
      .build();
    const rows = await this.query<DbRow>(plan);
    return rows.length > 0 ? rowToRecord(rows[0]!) : null;
  }
}

export class MemoryUsageStore implements UsageStore {
  readonly kind = "memory" as const;
  private readonly rows = new Map<string, UsageRecord>();
  async insert(record: UsageRecord): Promise<void> {
    if (!this.rows.has(record.evidenceRef)) this.rows.set(record.evidenceRef, record);
  }
  async get(evidenceRef: string): Promise<UsageRecord | null> {
    return this.rows.get(evidenceRef) ?? null;
  }
}

export function createUsageStore(): UsageStore {
  const db = getDatabase().db;
  if (!db) return new MemoryUsageStore();
  return new PostgresUsageStore(db);
}

let sharedUsageStore: UsageStore | null = null;

export function getSharedUsageStore(): UsageStore {
  sharedUsageStore ??= createUsageStore();
  return sharedUsageStore;
}

export function setSharedUsageStore(store: UsageStore): void {
  sharedUsageStore = store;
}
