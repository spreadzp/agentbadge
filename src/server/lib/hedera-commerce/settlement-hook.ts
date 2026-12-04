/** EPIC-283 SLICE-283-5: translate x402 settle hooks into evidence rows. */
import type { SettleResultContext, HTTPTransportContext } from "@x402/core/server";
import {
  persistSettlementEvidence,
  sha256Hex,
  type HederaEvidenceStore,
  type NewHederaPaymentEvidence,
} from "./evidence";
import { HEDERA_SKU_BY_PATH } from "./skus";
import { pushSettlementFact, usageCorrelationKey } from "./usage-correlation";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

export function transportPath(context: SettleResultContext): string | null {
  const transport = context.transportContext as HTTPTransportContext | undefined;
  return transport?.request?.path ?? null;
}

export function skuIdForContext(context: SettleResultContext): string {
  const path = transportPath(context);
  return (path ? HEDERA_SKU_BY_PATH[path] : undefined) ?? "hedera-commerce:unknown";
}

export function evidenceFromSettleContext(context: SettleResultContext): NewHederaPaymentEvidence {
  const requirements = context.requirements;
  const result = context.result;
  const payload = asRecord(context.paymentPayload.payload);
  const payer =
    result.payer
    ?? (typeof payload?.payer === "string" ? payload.payer : null)
    ?? (typeof payload?.from === "string" ? payload.from : null)
    ?? null;
  const extensions = asRecord(context.declaredExtensions);
  const path = transportPath(context);
  return {
    network: String(result.network ?? requirements.network),
    settleTxId: result.transaction,
    payerAccountId: payer,
    payTo: requirements.payTo,
    asset: requirements.asset,
    amountAtomic: result.amount ?? requirements.amount,
    skuId: skuIdForContext(context),
    offerId: typeof extensions?.offerId === "string" ? extensions.offerId : null,
    requestHash: sha256Hex({
      path,
      method: (context.transportContext as HTTPTransportContext | undefined)?.request?.method ?? null,
      paymentPayload: context.paymentPayload,
      requirements,
    }),
    requirements,
  };
}

export function createSettlementEvidenceHook(store: HederaEvidenceStore) {
  return async (context: SettleResultContext): Promise<void> => {
    if (!context.result.success || !context.result.transaction) return;
    const evidence = evidenceFromSettleContext(context);
    // persistSettlementEvidence is non-throwing by design: a storage failure is
    // queued for reconciliation and must never turn a settled payment into a
    // failed paid response.
    await persistSettlementEvidence(store, evidence);

    const transport = context.transportContext as HTTPTransportContext | undefined;
    const paymentHeader = transport?.request?.paymentHeader;
    if (paymentHeader) {
      pushSettlementFact({
        correlationKey: usageCorrelationKey(paymentHeader),
        txId: evidence.settleTxId,
        payer: evidence.payerAccountId,
        skuId: evidence.skuId,
        paidAmountAtomic: evidence.amountAtomic,
        recordedAtMs: Date.now(),
      });
    }
  };
}
