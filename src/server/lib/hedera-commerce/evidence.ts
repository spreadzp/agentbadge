/**
 * EPIC-283 SLICE-283-5: settlement evidence persistence for Hedera x402.
 *
 * The SDK stays storage-agnostic; the server owns this adapter. Postgres is
 * used when DATABASE_ENABLED is on, with the existing in-memory fallback when
 * it is off. Rows are idempotent by (network, settleTxId): a facilitator retry
 * or duplicate hook invocation can never create a second economic fact.
 */
import { createHash } from "node:crypto";
import { logger } from "@agentbadge/passport/logger";


export type HederaEvidenceState = "uncertain" | "confirmed";
export type HederaEvidenceProofStatus =
  | "provider_reported"
  | "verifier_confirmed";

export interface HederaPaymentEvidence {
  network: string;
  settleTxId: string;
  payerAccountId: string | null;
  payTo: string;
  asset: string;
  amountAtomic: string;
  skuId: string;
  offerId: string | null;
  requestHash: string;
  requirements: unknown;
  state: HederaEvidenceState;
  proofStatus: HederaEvidenceProofStatus;
  verificationAttempts: number;
  nextVerifyAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type NewHederaPaymentEvidence = Omit<
  HederaPaymentEvidence,
  | "state"
  | "proofStatus"
  | "verificationAttempts"
  | "nextVerifyAtMs"
  | "createdAtMs"
  | "updatedAtMs"
> & {
  state?: HederaEvidenceState;
  proofStatus?: HederaEvidenceProofStatus;
  verificationAttempts?: number;
  nextVerifyAtMs?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
};

export interface EvidenceWriteFailure {
  network: string;
  settleTxId: string;
  skuId: string;
  error: string;
  payload: unknown;
  createdAtMs: number;
}

export interface HederaEvidenceStore {
  readonly kind: "memory" | "postgres";
  ready(): Promise<void>;
  record(evidence: NewHederaPaymentEvidence): Promise<"inserted" | "duplicate">;
  enqueueWriteFailure(failure: EvidenceWriteFailure): Promise<void>;
  listUncertain(limit?: number, nowMs?: number): Promise<HederaPaymentEvidence[]>;
  markVerified(network: string, settleTxId: string): Promise<boolean>;
  markVerificationFailure(
    network: string,
    settleTxId: string,
    retryDelayMs: number,
  ): Promise<void>;
  /** Test/support visibility into rows; not a public API surface. */
  listAll(): Promise<HederaPaymentEvidence[]>;
  listWriteFailures(): Promise<EvidenceWriteFailure[]>;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(",")}}`;
}

export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function withDefaults(evidence: NewHederaPaymentEvidence): HederaPaymentEvidence {
  const now = Date.now();
  return {
    ...evidence,
    state: evidence.state ?? "uncertain",
    proofStatus: evidence.proofStatus ?? "provider_reported",
    verificationAttempts: evidence.verificationAttempts ?? 0,
    nextVerifyAtMs: evidence.nextVerifyAtMs ?? now,
    createdAtMs: evidence.createdAtMs ?? now,
    updatedAtMs: evidence.updatedAtMs ?? now,
  };
}

export class MemoryHederaEvidenceStore implements HederaEvidenceStore {
  readonly kind = "memory" as const;
  private readonly rows = new Map<string, HederaPaymentEvidence>();
  private readonly failures: EvidenceWriteFailure[] = [];

  ready(): Promise<void> {
    return Promise.resolve();
  }

  record(evidence: NewHederaPaymentEvidence): Promise<"inserted" | "duplicate"> {
    const row = withDefaults(evidence);
    const key = `${row.network}:${row.settleTxId}`;
    if (this.rows.has(key)) return Promise.resolve("duplicate");
    this.rows.set(key, row);
    return Promise.resolve("inserted");
  }

  enqueueWriteFailure(failure: EvidenceWriteFailure): Promise<void> {
    this.failures.push(failure);
    return Promise.resolve();
  }

  listUncertain(limit = 50, nowMs = Date.now()): Promise<HederaPaymentEvidence[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .filter((row) => row.state === "uncertain" && row.nextVerifyAtMs <= nowMs)
        .sort((a, b) => a.nextVerifyAtMs - b.nextVerifyAtMs)
        .slice(0, limit),
    );
  }

  markVerified(network: string, settleTxId: string): Promise<boolean> {
    const key = `${network}:${settleTxId}`;
    const row = this.rows.get(key);
    if (!row) return Promise.resolve(false);
    row.state = "confirmed";
    row.proofStatus = "verifier_confirmed";
    row.verificationAttempts += 1;
    row.updatedAtMs = Date.now();
    return Promise.resolve(true);
  }

  markVerificationFailure(
    network: string,
    settleTxId: string,
    retryDelayMs: number,
  ): Promise<void> {
    const row = this.rows.get(`${network}:${settleTxId}`);
    if (!row) return Promise.resolve();
    row.verificationAttempts += 1;
    row.nextVerifyAtMs = Date.now() + retryDelayMs;
    row.updatedAtMs = Date.now();
    return Promise.resolve();
  }

  listAll(): Promise<HederaPaymentEvidence[]> {
    return Promise.resolve([...this.rows.values()]);
  }

  listWriteFailures(): Promise<EvidenceWriteFailure[]> {
    return Promise.resolve([...this.failures]);
  }
}

/**
 * Persist one settlement. This function is deliberately non-throwing: payment
 * settlement already happened and a storage outage must not retroactively fail
 * the paid request. Failures are logged and queued for reconciliation.
 */
export async function persistSettlementEvidence(
  store: HederaEvidenceStore,
  evidence: NewHederaPaymentEvidence,
): Promise<void> {
  try {
    const result = await store.record(evidence);
    if (result === "duplicate") {
      logger.info("hedera-commerce evidence duplicate ignored", {
        network: evidence.network,
        settleTxId: evidence.settleTxId,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("hedera-commerce evidence write failed; queued", {
      network: evidence.network,
      settleTxId: evidence.settleTxId,
      error: message,
    });
    try {
      await store.enqueueWriteFailure({
        network: evidence.network,
        settleTxId: evidence.settleTxId,
        skuId: evidence.skuId,
        error: message,
        payload: evidence,
        createdAtMs: Date.now(),
      });
    } catch (queueError) {
      logger.error("hedera-commerce evidence reconcile queue write failed", {
        network: evidence.network,
        settleTxId: evidence.settleTxId,
        error: queueError instanceof Error ? queueError.message : String(queueError),
      });
    }
  }
}
