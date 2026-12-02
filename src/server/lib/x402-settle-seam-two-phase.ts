/**
 * SLICE-181-2 (D-181-3) + SLICE-282-2: two-phase settle seam — verify
 * now, let the route decide commit() (work succeeded → settle) or
 * refuse() (no charge). Split out of x402-settle-seam.ts for the
 * 300-line cap; the seam file re-exports this module's public API.
 *
 * On the arc self-settle rail verify already means "tx landed
 * on-chain", so the handle exposes selfSettled{tx} and refuse()
 * records + attempts a refund through opts.refunds (REFUND_AUTO_ENABLED
 * gates the tx send; "pending" records are the manual-ops queue).
 *
 * 282-2: when opts.verifiedPayments is present the pending
 * verified_payments row lands BEFORE the handle is exposed (C1,
 * fail-closed — a write error propagates, never a 402 re-challenge);
 * commit()/refuse() then fire best-effort state flips (C9).
 */

import type { Context } from "hono";
import { logger } from "@agentbadge/passport/logger";
import type { PaymentRequirements } from "@agentbadge/circle-payments";
import type {
  UsageRecordStore,
  VerifiedPaymentInsert,
  VerifiedPaymentStore,
} from "@agentbadge/database";

import { refuse as refusalResponse } from "./error-response";
import type { RefundService } from "./refund-log";
import type { SettleSeamOptions, SettleSeamResult } from "./x402-settle-seam";
import {
  SeamStateError,
  settlePhase,
  verifyPhase,
} from "./x402-settle-seam.js";
import {
  flipVerified,
  persistVerified,
  verifiedTtlMs,
} from "./x402-settle-seam-verified.js";

/** SLICE-181-2 seam options — refund ledger for self-settled refusals. */
export interface TwoPhaseSeamOptions extends SettleSeamOptions {
  refunds?: RefundService;
  /** 282-2: verified_payments window — when present, the pending row is
   *  written before the handle is exposed (C1, fail-closed). */
  verifiedPayments?: VerifiedPaymentStore;
  /** 282-3: a committed payment writes the UsageRecord the pull
   *  endpoint's payment/usage claims are built from — without it a
   *  settled EaaS payment would fall to the credited/refund branch.
   *  D-282-CN-5: post-settle accounting only, never delivery proof —
   *  `delivered` additionally requires x402_fulfillment evidence. */
  usageRecords?: UsageRecordStore;
}

/**
 * A verified-but-not-settled payment (D-181-3). The route must end the
 * handle's life exactly once: commit() settles and returns the payment
 * result; refuse() answers 4xx WITHOUT settling (charged:false). For
 * self-settle rails the tx already landed on-chain at verify time, so
 * refuse() records + attempts a refund instead.
 */
export interface PaymentHandle {
  payer: `0x${string}`;
  requirements: PaymentRequirements;
  /** Receipt-pull lookup key (D-282-Q8) — same value the verified row
   *  and the eventual UsageRecord carry. */
  nonce?: string;
  /** settle + return the result; throws SeamStateError after refuse(). */
  commit(): Promise<SettleSeamResult>;
  /** 4xx refusal response; never settles. Throws SeamStateError after commit().
   *  Async since 282-4 — the refund record lands (keyed) before the
   *  response is formed. */
  refuse(
    code: "policy_refusal" | "insufficient_subject" | "execution_failed" | "data_unavailable",
    msg: string,
  ): Promise<Response>;
  /** Present when the payment tx is already on-chain (arc self-settle). */
  selfSettled?: { tx: string };
}

type SeamPhase = "verified" | "committed" | "refused";

/** D-282-CN-9 typed settle outcome. `definitive` — the facilitator
 *  affirmatively reported no settlement (money did NOT move; a fresh
 *  402 re-challenge is honest). `unknown` — transport/broadcast
 *  uncertainty (money MAY have moved; never a 402 — retry the same
 *  payment or resolve via receipt-pull chain recon). */
export class SettleOutcomeError extends Error {
  constructor(
    public readonly kind: "definitive" | "unknown",
    reason: string,
    public readonly cause?: unknown,
  ) {
    super(reason);
    this.name = "SettleOutcomeError";
  }
}

export function createSettleSeamTwoPhase(
  opts: TwoPhaseSeamOptions,
): (c: Context) => Promise<PaymentHandle | null> {
  // arc-audit C3: verified rows without the UsageRecord sink fail open
  // — every committed payment would answer `credited` on pull and seed
  // a refund for delivered work. Fail construction instead.
  if (opts.verifiedPayments && !opts.usageRecords) {
    throw new Error(
      "createSettleSeamTwoPhase: verifiedPayments requires usageRecords",
    );
  }
  return async (c) => {
    const v = await verifyPhase(c, opts);
    if (!v) return null;
    // 282-2 C1: the pending verified row lands BEFORE the handle is
    // exposed — persistVerified throws on write failure (fail-closed,
    // never a 402 re-challenge). Skipped only when the rail produced
    // no nonce (the row's unique key couldn't form).
    let verifiedId: string | undefined;
    if (opts.verifiedPayments && v.nonce !== undefined) {
      const nowMs = Date.now();
      const row = await persistVerified(opts.verifiedPayments, {
        network: v.requirements.network,
        payer: v.payer.toLowerCase(),
        nonce: v.nonce.toLowerCase(),
        paymentTx: v.selfSettleTx ?? null,
        amountAtomic: v.requirements.amount,
        asset: v.requirements.asset ?? null,
        resource: opts.resourceUrl ?? c.req.url,
        requirements:
          v.requirements as unknown as VerifiedPaymentInsert["requirements"],
        verifiedAtMs: nowMs,
        expiresAtMs: nowMs + verifiedTtlMs(),
      });
      // arc-audit H2: a terminal (committed|refused) row means this
      // payment was already driven — treat as replay, not a new handle.
      if (!row) return null;
      verifiedId = row.id;
    }
    let phase: SeamPhase = "verified";
    const selfTx = v.selfSettleTx;

    const handle: PaymentHandle = {
      payer: v.payer,
      requirements: v.requirements,
      nonce: v.nonce,
      ...(selfTx ? { selfSettled: { tx: selfTx } } : {}),

      async commit() {
        if (phase !== "verified") throw new SeamStateError(phase, "commit");
        let r;
        try {
          r = await settlePhase(v, opts);
        } catch (err) {
          // router.settle threw — transport/broadcast uncertainty. The
          // payment may be on-chain; the outcome is INDETERMINATE and
          // must never become pay-again semantics (D-282-CN-9).
          throw new SettleOutcomeError(
            "unknown",
            "settlement outcome unknown — retry the same payment or pull the receipt",
            err,
          );
        }
        if (!r) {
          // Facilitator affirmatively reported failure — definitive:
          // no money moved. The verified row stays pending until the
          // TTL sweep (a fresh verify+settle retry remains possible).
          throw new SettleOutcomeError(
            "definitive",
            "payment settlement failed — see PAYMENT-REQUIRED header",
          );
        }
        phase = "committed";
        if (verifiedId && opts.verifiedPayments) {
          // H2: awaited — a lost CAS means another drive owns the row.
          const flipped = await flipVerified(
            opts.verifiedPayments,
            verifiedId,
            "committed",
          );
          if (!flipped) {
            logger.warn(
              "x402-settle-seam: commit settled but verified flip lost the CAS — row already terminal",
              { verifiedId },
            );
          }
        }
        if (opts.usageRecords) {
          // The pull endpoint reads payment/settlement claims from
          // this row — keyed (network,payer,nonce), dup → null (C11).
          // D-282-CN-5: written BEFORE the handler runs — accounting
          // evidence only; fulfillment evidence is separate.
          // Errors still surface: a swallowed failure would starve the
          // delivered verdict (C3) — log anything the append drops.
          await opts.usageRecords
            .append({
              id: `ur_${crypto.randomUUID()}`,
              paymentId: r.tx ?? v.nonce ?? `vp_${verifiedId}`,
              resource: opts.resourceUrl ?? c.req.url,
              requestId: `rp_${r.payer.toLowerCase()}_${v.nonce ?? r.tx ?? verifiedId}`,
              amount: r.amountAtomic,
              currency: v.requirements.asset ?? "USDC",
              network: r.sourceChain ?? v.requirements.network,
              payerAddress: r.payer.toLowerCase(),
              nonce: (v.nonce ?? r.tx)?.toLowerCase() ?? null,
              txHash: r.tx ?? null,
              createdAtMs: Date.now(),
              payload: {},
            })
            .catch((e) => {
              logger.error(
                "x402-settle-seam: usage-record append failed — payment settled but delivered verdict will miss",
                { verifiedId, error: e instanceof Error ? e.message : String(e) },
              );
              return null;
            });
        }
        return r;
      },

      async refuse(code, msg) {
        if (phase !== "verified") throw new SeamStateError(phase, "refuse");
        let refund;
        if (handle.selfSettled && opts.refunds) {
          // H3: the keyed refund record lands FIRST (idempotent
          // createOrGet) — a throw here keeps the row pending for an
          // honest retry instead of a refused row with lost debt.
          const rec = await opts.refunds.recordRefund({
            payer: handle.payer,
            amountAtomic: v.requirements.amount,
            paymentTx: handle.selfSettled.tx,
            reason: msg,
            network: v.requirements.network,
            nonce: v.nonce,
          });
          refund = { status: rec.status };
          phase = "refused";
          if (verifiedId && opts.verifiedPayments) {
            const flipped = await flipVerified(
              opts.verifiedPayments,
              verifiedId,
              "refused",
            );
            // H2: flip lost → another drive owns the row (e.g. a
            // racing commit) — do NOT send the refund; the worker's
            // UR re-check voids the debt if delivery evidence lands.
            if (!flipped) {
              logger.warn(
                "x402-settle-seam: refuse recorded but verified flip lost the CAS — skipping auto-refund",
                { verifiedId },
              );
            } else {
              void opts.refunds.tryAutoRefund(rec);
            }
          } else {
            void opts.refunds.tryAutoRefund(rec);
          }
        } else {
          phase = "refused";
          if (verifiedId && opts.verifiedPayments) {
            await flipVerified(opts.verifiedPayments, verifiedId, "refused");
          }
        }
        return refusalResponse(c, code, msg, {
          ...(refund ? { refund } : {}),
        });
      },
    };
    return handle;
  };
}
