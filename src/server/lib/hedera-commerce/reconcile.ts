/** EPIC-283 SLICE-283-5: mirror-node verification sweep for settlement evidence. */
import { logger } from "@agentbadge/passport/logger";
import type { HederaEvidenceStore, HederaPaymentEvidence } from "./evidence";

export interface MirrorTransfer {
  account: string;
  amount: number;
  is_approval?: boolean;
}

export interface MirrorTransaction {
  transaction_id: string;
  result: string;
  transfers?: MirrorTransfer[];
}

export interface MirrorTransactionsResponse {
  transactions?: MirrorTransaction[];
}

export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** Hedera SDK tx ids use account@seconds.nanos; mirror-node paths use account-seconds-nanos. */
export function mirrorTransactionId(txId: string): string {
  const [account, validStart] = txId.split("@");
  if (!account || !validStart) return txId;
  return `${account}-${validStart.replace(".", "-")}`;
}

export function verifyMirrorSettlement(
  evidence: HederaPaymentEvidence,
  body: MirrorTransactionsResponse,
): { ok: boolean; reason: string } {
  const expectedMirrorId = mirrorTransactionId(evidence.settleTxId);
  const tx = body.transactions?.find((candidate) => candidate.transaction_id === expectedMirrorId)
    ?? body.transactions?.[0];
  if (!tx) return { ok: false, reason: "transaction not found by mirror node" };
  if (tx.result !== "SUCCESS") return { ok: false, reason: `mirror result ${tx.result}` };

  // HBAR (0.0.0) is represented in transfers. Token evidence remains a later
  // extension; current Hedera commerce SKUs are HBAR-only.
  if (evidence.asset !== "0.0.0") return { ok: false, reason: "non-HBAR evidence verification unsupported" };
  const amount = Number(evidence.amountAtomic);
  const credit = (tx.transfers ?? []).some((transfer) =>
    transfer.account === evidence.payTo && transfer.amount === amount,
  );
  const debit = evidence.payerAccountId
    ? (tx.transfers ?? []).some((transfer) =>
      transfer.account === evidence.payerAccountId && transfer.amount === -amount,
    )
    : true;
  if (!credit) return { ok: false, reason: "payTo HBAR credit not found" };
  if (!debit) return { ok: false, reason: "payer HBAR debit not found" };
  return { ok: true, reason: "mirror node confirmed payer/payTo HBAR transfer" };
}

export async function verifyEvidenceWithMirror(
  evidence: HederaPaymentEvidence,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  mirrorBaseUrl = "https://testnet.mirrornode.hedera.com",
): Promise<{ ok: boolean; reason: string }> {
  const id = mirrorTransactionId(evidence.settleTxId);
  const response = await fetchImpl(`${mirrorBaseUrl}/api/v1/transactions/${id}`);
  if (!response.ok) {
    return { ok: false, reason: `mirror node HTTP ${response.status}` };
  }
  return verifyMirrorSettlement(evidence, (await response.json()) as MirrorTransactionsResponse);
}

export function reconcileBackoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
}

export async function sweepHederaEvidenceOnce(
  store: HederaEvidenceStore,
  opts: {
    limit?: number;
    fetchImpl?: FetchLike;
    mirrorBaseUrl?: string;
    nowMs?: number;
  } = {},
): Promise<{ checked: number; confirmed: number; failed: number }> {
  const rows = await store.listUncertain(opts.limit ?? 25, opts.nowMs ?? Date.now());
  let confirmed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const verification = await verifyEvidenceWithMirror(row, opts.fetchImpl, opts.mirrorBaseUrl);
      if (verification.ok) {
        await store.markVerified(row.network, row.settleTxId);
        confirmed += 1;
      } else {
        await store.markVerificationFailure(
          row.network,
          row.settleTxId,
          reconcileBackoffMs(row.verificationAttempts + 1),
        );
        failed += 1;
        const attempts = row.verificationAttempts + 1;
        const log = attempts >= 5 ? logger.error : logger.warn;
        log("hedera evidence not yet mirror-confirmed", {
          settleTxId: row.settleTxId,
          reason: verification.reason,
          attempts,
          alert: attempts >= 5 ? "reconcile_pending_expired" : undefined,
        });
      }
    } catch (error) {
      await store.markVerificationFailure(
        row.network,
        row.settleTxId,
        reconcileBackoffMs(row.verificationAttempts + 1),
      );
      failed += 1;
      logger.warn("hedera evidence mirror verification error", {
        settleTxId: row.settleTxId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { checked: rows.length, confirmed, failed };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startHederaEvidenceSweeper(
  store: HederaEvidenceStore,
  opts: { intervalMs?: number; fetchImpl?: FetchLike; mirrorBaseUrl?: string } = {},
): void {
  if (timer) return;
  const intervalMs = opts.intervalMs ?? 30_000;
  const tick = () => {
    void sweepHederaEvidenceOnce(store, opts).catch((error) =>
      logger.warn("hedera evidence sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  setTimeout(tick, 2_000).unref?.();
  logger.info("hedera evidence sweeper started", { intervalMs });
}

export function stopHederaEvidenceSweeper(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
