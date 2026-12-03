/** EPIC-283 SLICE-283-5: Postgres backend for Hedera settlement evidence. */
import { param } from "@agentbadge/database";
import { getDatabase } from "../database";
import {
  MemoryHederaEvidenceStore,
  withDefaults,
  type EvidenceWriteFailure,
  type HederaEvidenceProofStatus,
  type HederaEvidenceState,
  type HederaEvidenceStore,
  type HederaPaymentEvidence,
  type NewHederaPaymentEvidence,
} from "./evidence";

type Db = NonNullable<ReturnType<typeof getDatabase>["db"]>;

// Built query plan — executed through db.runtime().query/execute.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Plan = any;

const txt = (value: string | null | undefined) =>
  param(value ?? null, { codecId: "pg/text@1" });

const ROW_SPEC = {
  network: "pg/text@1",
  settleTxId: "pg/text@1",
  payerAccountId: "pg/text@1",
  payTo: "pg/text@1",
  asset: "pg/text@1",
  amountAtomic: "pg/text@1",
  skuId: "pg/text@1",
  offerId: "pg/text@1",
  requestHash: "pg/text@1",
  requirements: "pg/text@1",
  state: "pg/text@1",
  proofStatus: "pg/text@1",
  verificationAttempts: "pg/int4@1",
  nextVerifyAtMs: "pg/text@1",
  createdAtMs: "pg/text@1",
  updatedAtMs: "pg/text@1",
} as const;

interface DbRow {
  network: string;
  settleTxId: string;
  payerAccountId: string | null;
  payTo: string;
  asset: string;
  amountAtomic: string;
  skuId: string;
  offerId: string | null;
  requestHash: string;
  requirements: string;
  state: HederaEvidenceState;
  proofStatus: HederaEvidenceProofStatus;
  verificationAttempts: number;
  nextVerifyAtMs: string;
  createdAtMs: string;
  updatedAtMs: string;
}

function rowToEvidence(row: DbRow): HederaPaymentEvidence {
  return {
    network: row.network,
    settleTxId: row.settleTxId,
    payerAccountId: row.payerAccountId,
    payTo: row.payTo,
    asset: row.asset,
    amountAtomic: row.amountAtomic,
    skuId: row.skuId,
    offerId: row.offerId,
    requestHash: row.requestHash,
    requirements: JSON.parse(row.requirements),
    state: row.state,
    proofStatus: row.proofStatus,
    verificationAttempts: row.verificationAttempts,
    nextVerifyAtMs: Number(row.nextVerifyAtMs),
    createdAtMs: Number(row.createdAtMs),
    updatedAtMs: Number(row.updatedAtMs),
  };
}

function selectPlans(db: Db): { all: Plan; uncertain: Plan; failures: Plan } {
  return {
    all: db.raw
      .sql`SELECT "network","settleTxId","payerAccountId","payTo","asset","amountAtomic","skuId","offerId","requestHash","requirements"::text AS "requirements","state","proofStatus","verificationAttempts","nextVerifyAtMs","createdAtMs","updatedAtMs" FROM "hederaPaymentEvidence" ORDER BY "createdAtMs" ASC`
      .returnsRow(ROW_SPEC)
      .build(),
    uncertain: db.raw
      .sql`SELECT "network","settleTxId","payerAccountId","payTo","asset","amountAtomic","skuId","offerId","requestHash","requirements"::text AS "requirements","state","proofStatus","verificationAttempts","nextVerifyAtMs","createdAtMs","updatedAtMs" FROM "hederaPaymentEvidence" WHERE "state" = 'uncertain' ORDER BY "nextVerifyAtMs" ASC LIMIT 100`
      .returnsRow(ROW_SPEC)
      .build(),
    failures: db.raw
      .sql`SELECT "network","settleTxId","skuId","error","payload"::text AS "payload","createdAtMs" FROM "hederaEvidenceReconcileQueue" ORDER BY "createdAtMs" ASC`
      .returnsRow({
        network: "pg/text@1",
        settleTxId: "pg/text@1",
        skuId: "pg/text@1",
        error: "pg/text@1",
        payload: "pg/text@1",
        createdAtMs: "pg/text@1",
      })
      .build(),
  };
}

export class PostgresHederaEvidenceStore implements HederaEvidenceStore {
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

  /** Hackathon-safe idempotent DDL. Post-hackathon this should move into the shared database package migrations. */
  private async ensureSchema(): Promise<void> {
    const statements = [
      this.db.raw.sql`CREATE TABLE IF NOT EXISTS "hederaPaymentEvidence" (
        "network" text NOT NULL,
        "settleTxId" text NOT NULL,
        "payerAccountId" text,
        "payTo" text NOT NULL,
        "asset" text NOT NULL,
        "amountAtomic" text NOT NULL,
        "skuId" text NOT NULL,
        "offerId" text,
        "requestHash" text NOT NULL,
        "requirements" json NOT NULL,
        "state" text NOT NULL,
        "proofStatus" text NOT NULL,
        "verificationAttempts" integer NOT NULL DEFAULT 0,
        "nextVerifyAtMs" text NOT NULL,
        "createdAtMs" text NOT NULL,
        "updatedAtMs" text NOT NULL,
        PRIMARY KEY ("network", "settleTxId")
      )`.affectedCount().build(),
      this.db.raw.sql`CREATE INDEX IF NOT EXISTS "hederaPaymentEvidence_uncertain_idx" ON "hederaPaymentEvidence" ("state", "nextVerifyAtMs")`.affectedCount().build(),
      this.db.raw.sql`CREATE TABLE IF NOT EXISTS "hederaEvidenceReconcileQueue" (
        "id" bigserial PRIMARY KEY,
        "network" text NOT NULL,
        "settleTxId" text NOT NULL,
        "skuId" text NOT NULL,
        "error" text NOT NULL,
        "payload" json NOT NULL,
        "createdAtMs" text NOT NULL
      )`.affectedCount().build(),
    ];
    for (const plan of statements) await this.db.runtime().execute(plan);
  }

  async record(evidence: NewHederaPaymentEvidence): Promise<"inserted" | "duplicate"> {
    const row = withDefaults(evidence);
    const payload = JSON.stringify(row.requirements ?? null);
    const existsPlan = this.db.raw.sql`SELECT "settleTxId" FROM "hederaPaymentEvidence"
      WHERE "network" = ${row.network} AND "settleTxId" = ${row.settleTxId} LIMIT 1`
      .returnsRow({ settleTxId: "pg/text@1" })
      .build();
    if ((await this.query<{ settleTxId: string }>(existsPlan)).length > 0) return "duplicate";
    const plan = this.db.raw.sql`INSERT INTO "hederaPaymentEvidence"
      ("network","settleTxId","payerAccountId","payTo","asset","amountAtomic","skuId","offerId","requestHash","requirements","state","proofStatus","verificationAttempts","nextVerifyAtMs","createdAtMs","updatedAtMs")
      VALUES (${row.network}, ${row.settleTxId}, ${txt(row.payerAccountId)}, ${row.payTo}, ${row.asset}, ${row.amountAtomic}, ${row.skuId}, ${txt(row.offerId)}, ${row.requestHash}, ${payload}::json, ${row.state}, ${row.proofStatus}, ${row.verificationAttempts}, ${String(row.nextVerifyAtMs)}, ${String(row.createdAtMs)}, ${String(row.updatedAtMs)})
      ON CONFLICT ("network", "settleTxId") DO NOTHING`.affectedCount().build();
    await this.execute(plan);
    return "inserted";
  }

  async enqueueWriteFailure(failure: EvidenceWriteFailure): Promise<void> {
    const payload = JSON.stringify(failure.payload ?? null);
    const plan = this.db.raw.sql`INSERT INTO "hederaEvidenceReconcileQueue"
      ("network","settleTxId","skuId","error","payload","createdAtMs")
      VALUES (${failure.network}, ${failure.settleTxId}, ${failure.skuId}, ${failure.error}, ${payload}::json, ${String(failure.createdAtMs)})`.affectedCount().build();
    await this.execute(plan);
  }

  async listUncertain(limit = 50, nowMs = Date.now()): Promise<HederaPaymentEvidence[]> {
    const rows = (await this.query<DbRow>(selectPlans(this.db).uncertain)).map(rowToEvidence);
    return rows.filter((row) => row.nextVerifyAtMs <= nowMs).slice(0, limit);
  }

  async markVerified(network: string, settleTxId: string): Promise<boolean> {
    const plan = this.db.raw.sql`UPDATE "hederaPaymentEvidence"
      SET "state" = 'confirmed', "proofStatus" = 'verifier_confirmed',
        "verificationAttempts" = "verificationAttempts" + 1,
        "updatedAtMs" = ${String(Date.now())}
      WHERE "network" = ${network} AND "settleTxId" = ${settleTxId}`.affectedCount().build();
    return (await this.execute(plan)) > 0;
  }

  async markVerificationFailure(network: string, settleTxId: string, retryDelayMs: number): Promise<void> {
    const plan = this.db.raw.sql`UPDATE "hederaPaymentEvidence"
      SET "verificationAttempts" = "verificationAttempts" + 1,
        "nextVerifyAtMs" = ${String(Date.now() + retryDelayMs)},
        "updatedAtMs" = ${String(Date.now())}
      WHERE "network" = ${network} AND "settleTxId" = ${settleTxId}`.affectedCount().build();
    await this.execute(plan);
  }

  async listAll(): Promise<HederaPaymentEvidence[]> {
    return (await this.query<DbRow>(selectPlans(this.db).all)).map(rowToEvidence);
  }

  async listWriteFailures(): Promise<EvidenceWriteFailure[]> {
    const rows = await this.query<{
      network: string;
      settleTxId: string;
      skuId: string;
      error: string;
      payload: string;
      createdAtMs: string;
    }>(selectPlans(this.db).failures);
    return rows.map((row) => ({
      network: row.network,
      settleTxId: row.settleTxId,
      skuId: row.skuId,
      error: row.error,
      payload: JSON.parse(row.payload),
      createdAtMs: Number(row.createdAtMs),
    }));
  }
}




export function createHederaEvidenceStore(): HederaEvidenceStore {
  const db = getDatabase().db;
  if (!db) return new MemoryHederaEvidenceStore();
  return new PostgresHederaEvidenceStore(db);
}
