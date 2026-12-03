/** Chain fallback for the receipt-pull route. Kept separate so the HTTP
 *  gate order stays readable under the 300-line cap. Every chain read is
 *  a fresh observation; a USED bit proves nonce consumption, not seller
 *  debt — payee/amount require settlement evidence or enrichment. */
import type { Context } from "hono";
import type { RefundRecordStore } from "@agentbadge/database";

import type { ReceiptPullQuery } from "./auth.js";
import type { ReceiptPullChain } from "./chain.js";
import {
  claim,
  creditBody,
  credited,
  fail,
  refundClaims,
  type ReceiptClaim,
} from "./pull-helpers.js";

function localMissClaims(): ReceiptClaim[] {
  return [
    claim("usage_accounting", "NOT_FOUND", "usage_record", {
      detail: "no seller-local usage row for the canonical payment identity",
    }),
    claim("fulfillment", "INDETERMINATE", "usage_record", {
      detail: "no fulfillment evidence can exist without a usage row",
    }),
  ];
}

export async function chainFallback(args: {
  c: Context;
  query: ReceiptPullQuery;
  base: Record<string, unknown>;
  chain: ReceiptPullChain;
  refundRecords: RefundRecordStore;
  payTo?: string;
  asset?: string;
  resource?: unknown;
}): Promise<Response | null> {
  const { c, query, base, chain } = args;
  const observedAt = new Date().toISOString();
  const state = await chain.authorizationState(
    query.payer as `0x${string}`,
    query.nonce as `0x${string}`,
  );
  if (state === "unavailable") return fail(c, 503, "service_unavailable");
  if (state === "used") {
    const claims = [
      claim("payment_execution", "VALID", "chain.authorizationState", {
        observedAt,
        detail: "authorization nonce is consumed; payee/amount not yet proven",
      }),
      claim("settlement", "INDETERMINATE", "chain.authorizationState", {
        observedAt,
        detail: "nonce consumption does not prove payment to this seller",
      }),
      ...localMissClaims(),
    ];
    const { row, status } = await credited(
      args.refundRecords,
      query,
      "chain_used",
    );
    return c.json(
      creditBody({
        base,
        row,
        status,
        asset: args.asset,
        claims: [...claims, ...refundClaims(row)],
        extra: { resource: args.resource },
      }),
    );
  }

  // H1 self-settle rail: nonce IS the broadcast txHash. Only a successful
  // TwA paying OUR payTo is settlement evidence for this seller.
  // Transport throws are UNAVAILABLE (D-282-CN-6) — never not_found.
  let ev;
  try {
    ev = await chain.settlementEvidence(query.nonce as `0x${string}`);
  } catch {
    return fail(c, 503, "service_unavailable");
  }
  if (ev) {
    let status;
    try {
      status = await chain.receiptStatus(query.nonce as `0x${string}`);
    } catch {
      return fail(c, 503, "service_unavailable");
    }
    const ours =
      ev.authorizer.toLowerCase() === query.payer &&
      (!args.payTo || ev.to.toLowerCase() === args.payTo.toLowerCase());
    // Broadcast but unmined: payment outcome genuinely indeterminate —
    // conservative pending (don't pay again), never not_found.
    if (ours && status === null) {
      c.header("Retry-After", "15");
      return c.json({
        ...base,
        verdict: "pending",
        claims: [
          claim("payment_execution", "INDETERMINATE", "chain.transaction", {
            observedAt,
            reference: query.nonce,
            detail: "settlement tx broadcast but receipt not yet available",
          }),
          claim("settlement", "INDETERMINATE", "chain.transaction", {
            observedAt,
            reference: query.nonce,
          }),
          ...localMissClaims(),
        ],
        credit: null,
      });
    }
    if (status === "success" && ours) {
      const claims = [
        claim("payment_execution", "VALID", "chain.transaction", {
          observedAt,
          reference: query.nonce,
        }),
        claim("settlement", "VALID", "chain.transaction_receipt", {
          observedAt,
          reference: query.nonce,
          detail: "successful transferWithAuthorization to seller payTo",
        }),
        ...localMissClaims(),
      ];
      const { row, status: s } = await credited(
        args.refundRecords,
        query,
        "chain_used",
        {
          paymentTx: query.nonce,
          amountAtomic: ev.amountAtomic.toString(),
          asset: args.asset,
        },
      );
      return c.json(
        creditBody({
          base,
          row,
          status: s,
          asset: args.asset,
          claims: [...claims, ...refundClaims(row)],
          extra: { resource: args.resource },
        }),
      );
    }
    // A real tx that is not a successful payment to THIS seller is not
    // negative universal-payment evidence. Keep the x402 `not_found`
    // compatibility projection only as "no seller receipt/debt"; the
    // typed claims carry the narrower truth (D-282-CN-10/6).
    return c.json({
      ...base,
      verdict: "not_found" as const,
      claims: [
        claim("payment_execution", "NOT_MAPPABLE", "chain.transaction", {
          observedAt,
          reference: query.nonce,
          detail: "transaction evidence is not a successful payment obligation to this seller",
        }),
        claim("settlement", "NOT_MAPPABLE", "chain.transaction_receipt", {
          observedAt,
          reference: query.nonce,
          detail: status === "success"
            ? "payment settled to a different payee; absence of debt to this seller only"
            : "transaction is not successful settlement evidence",
        }),
        ...localMissClaims(),
      ],
      credit: null,
    });
  }
  return null;
}
