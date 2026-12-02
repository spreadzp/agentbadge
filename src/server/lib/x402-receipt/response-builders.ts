/** Response builders for verified/recon branches of receipt-pull. They
 *  keep semantic claims close to the evidence source and prevent bare
 *  x402 verdicts from becoming the canonical model. */
import type {
  RefundRecordRow,
  RefundRecordStore,
  VerifiedPaymentRow,
} from "@agentbadge/database";

import type { ReceiptPullQuery } from "./auth.js";
import {
  claim,
  creditBody,
  credited,
  refundClaims,
  type ReceiptClaim,
} from "./pull-helpers.js";

const iso = (ms: number) => new Date(ms).toISOString();

function noLocalUsageClaims(): ReceiptClaim[] {
  return [
    claim("usage_accounting", "NOT_FOUND", "usage_record", {
      detail: "no seller-local usage row for the canonical payment identity",
    }),
    claim("fulfillment", "INDETERMINATE", "usage_record", {
      detail: "delivery/fulfillment is not evidenced by the payment row",
    }),
  ];
}

export function pendingVerifiedBody(args: {
  base: Record<string, unknown>;
  vp: VerifiedPaymentRow;
  asset?: string;
}) {
  const { vp } = args;
  return {
    ...args.base,
    verdict: "pending" as const,
    resource: vp.resource,
    amount: vp.amountAtomic,
    asset: vp.asset ?? args.asset,
    claims: [
      claim("payment_verification", "VALID", "verified_payments", {
        reference: vp.id,
        observedAt: iso(vp.verifiedAtMs),
        detail: "authorization verified; two-phase settlement window open",
      }),
      claim("settlement", "INDETERMINATE", "verified_payments", {
        reference: vp.id,
        detail: `not yet committed; projection expires at ${iso(vp.expiresAtMs)}`,
      }),
      ...noLocalUsageClaims(),
    ],
    credit: null,
  };
}

export async function committedVerifiedBody(args: {
  base: Record<string, unknown>;
  query: ReceiptPullQuery;
  vp: VerifiedPaymentRow;
  refundRecords: RefundRecordStore;
  asset?: string;
}) {
  const { vp } = args;
  const claims = [
    claim("payment_verification", "VALID", "verified_payments", {
      reference: vp.id,
      observedAt: iso(vp.verifiedAtMs),
    }),
    claim("settlement", "VALID", "verified_payments", {
      reference: vp.id,
      detail: "commit reported settle success; commit timestamp is not persisted",
    }),
    ...noLocalUsageClaims(),
  ];
  const { row, status } = await credited(
    args.refundRecords,
    args.query,
    "verified_committed",
    {
      amountAtomic: vp.amountAtomic,
      asset: vp.asset,
      paymentTx: vp.paymentTx,
    },
  );
  return creditBody({
    base: args.base,
    row,
    status,
    asset: args.asset,
    claims: [...claims, ...refundClaims(row)],
    extra: { resource: vp.resource, amount: vp.amountAtomic },
  });
}

export function existingReconBody(args: {
  base: Record<string, unknown>;
  row: RefundRecordRow;
  asset?: string;
  resource?: unknown;
}) {
  const { row } = args;
  const claims = [
    ...(row.paymentTx
      ? [
          claim("settlement", "VALID", "refund_records", {
            reference: row.id,
            detail: "server-verified payment transaction is present",
          }),
        ]
      : [
          claim("settlement", "INDETERMINATE", "refund_records", {
            reference: row.id,
            detail: "payment transaction/amount still require enrichment",
          }),
        ]),
    ...refundClaims(row),
  ];
  return creditBody({
    base: args.base,
    row,
    status: row.state,
    asset: args.asset,
    claims,
    extra: { resource: args.resource },
  });
}

export function legacyReconBody(args: {
  base: Record<string, unknown>;
  record: {
    paymentTx?: string;
    amountAtomic: string;
    asset?: string | null;
    status: string;
  };
  asset?: string;
  resource?: unknown;
}) {
  const { record } = args;
  return {
    ...args.base,
    verdict: "credited" as const,
    ...(record.paymentTx ? { tx: record.paymentTx } : {}),
    resource: args.resource,
    amount: record.amountAtomic,
    asset: record.asset ?? args.asset,
    claims: [
      claim("settlement", record.paymentTx ? "VALID" : "INDETERMINATE", "legacy_refund_log", {
        detail: "legacy refund/recon row; provenance is weaker than keyed receipt-pull records",
      }),
      claim("reconciliation", "VALID", "legacy_refund_log", {
        detail: `legacy reconciliation case ${record.status}`,
      }),
      claim("refund_execution", record.status === "sent" ? "VALID" : "INDETERMINATE", "legacy_refund_log", {
        detail: `legacy refund execution state ${record.status}`,
      }),
    ],
    credit: { kind: "refund", status: record.status },
  };
}

/** `not_found` is valid only after the chain fallback has established a
 *  fresh UNUSED observation on a supported network. */
export function authoritativeNotFoundBody(base: Record<string, unknown>) {
  const observedAt = new Date().toISOString();
  return {
    ...base,
    verdict: "not_found" as const,
    claims: [
      claim("payment_execution", "NOT_FOUND", "chain.authorizationState", {
        observedAt,
        detail: "fresh probe reports the authorization nonce unused",
      }),
      claim("settlement", "NOT_FOUND", "chain.authorizationState", {
        observedAt,
      }),
      claim("usage_accounting", "NOT_FOUND", "usage_record"),
      claim("fulfillment", "NOT_FOUND", "usage_record"),
    ],
    credit: null,
  };
}
