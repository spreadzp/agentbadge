/**
 * SLICE-282-2 (EPIC-282): verified_payments lifecycle helpers for the
 * two-phase settle seam — split out of x402-settle-seam.ts to keep
 * both under the 300-line cap.
 *
 * - extractNonce (D-282-Q8): EVM → payload.authorization.nonce;
 *   self-settle → the presented txHash. Decoded once here — the
 *   middleware never re-reads the payment payload.
 * - persistVerified (C1): the pending row MUST land before the handle
 *   is exposed — an insert throw propagates (fail-closed, never a
 *   402 re-challenge). Unique conflict → existing row; the
 *   authorization-context compare (D-282-Q12) separates a legit retry
 *   from a divergent nonce claim → `nonce_conflict` anomaly.
 * - flipVerified (C9): commit/refuse state flips are best-effort —
 *   UsageRecord precedence makes a stuck flip harmless (D-282-Q11);
 *   failures log `verified_flip_failed` and stamp flipLoggedAtMs.
 *
 * Provenance semantics (D-282-CN-8): a verified_payments row is a
 * mutable verification PROJECTION, not a canonical payment fact.
 * verifiedAtMs is the observation time of the verify event;
 * expiresAtMs is its freshness boundary — after it the observation
 * says nothing about current external state and the chain probe
 * becomes authoritative. Canonical economic identity stays
 * (network,payer,nonce); the row id is never part of it (D-282-CN-3).
 */
import {
  ARC_SELF_SETTLE_SCHEME,
  type PaymentRequirements,
} from "@agentbadge/circle-payments";
import type {
  VerifiedPaymentInsert,
  VerifiedPaymentRow,
  VerifiedPaymentStore,
} from "@agentbadge/database";
import { logger } from "@agentbadge/passport/logger";

/** Env-tunable verified window (D-282-Q15); route_max+margin < TTL
 *  is the operator invariant — 10m default. */
export function verifiedTtlMs(): number {
  return Number(process.env.RECEIPT_PULL_VERIFIED_TTL_MS) || 600_000;
}

interface PaymentPayloadLike {
  payload?: Record<string, unknown>;
}

/** EIP-3009 authorization.nonce on exact rails; the presented txHash
 *  IS the nonce on self-settle (the client broadcast already landed). */
export function extractNonce(
  payload: PaymentPayloadLike,
  requirements: PaymentRequirements,
  selfSettleTx?: string,
): string | undefined {
  if (requirements.scheme === ARC_SELF_SETTLE_SCHEME) return selfSettleTx;
  const auth = (
    payload.payload as
      | { authorization?: { nonce?: unknown } }
      | undefined
  )?.authorization;
  return typeof auth?.nonce === "string" ? auth.nonce : undefined;
}

/** The fields a retry must echo for the conflict to be "same payment"
 *  rather than a nonce claim under divergent context (D-282-Q12). */
function sameAuthorizationContext(
  row: VerifiedPaymentRow,
  ctx: {
    network: string;
    payer: string;
    nonce: string;
    paymentTx: string | null;
    amountAtomic: string;
    asset: string | null;
  },
): boolean {
  return (
    row.network === ctx.network &&
    row.payer === ctx.payer &&
    row.nonce === ctx.nonce &&
    row.amountAtomic === ctx.amountAtomic &&
    row.asset === ctx.asset &&
    row.paymentTx === ctx.paymentTx
  );
}

/** Insert-or-return-existing. Throws on store failure (C1); logs
 *  `nonce_conflict` when the claimed nonce sits under a different
 *  authorization context — the OLD record stays authoritative.
 *  arc-audit H2: returns null when the existing row is already
 *  terminal (committed|refused) — a retry of a consumed payment must
 *  not mint a live handle (double-drive: commit + refund). */
export async function persistVerified(
  store: VerifiedPaymentStore,
  ctx: {
    network: string;
    payer: string;
    nonce: string;
    paymentTx: string | null;
    amountAtomic: string;
    asset: string | null;
    resource: string;
    requirements: VerifiedPaymentInsert["requirements"];
    verifiedAtMs: number;
    expiresAtMs: number;
  },
): Promise<VerifiedPaymentRow | null> {
  const inserted = await store.insert({
    network: ctx.network,
    payer: ctx.payer,
    nonce: ctx.nonce,
    paymentTx: ctx.paymentTx,
    amountAtomic: ctx.amountAtomic,
    asset: ctx.asset,
    resource: ctx.resource,
    requirements: ctx.requirements,
    verifiedAtMs: ctx.verifiedAtMs,
    expiresAtMs: ctx.expiresAtMs,
  });
  if (inserted) return inserted;
  const existing = await store.getByKey(ctx.network, ctx.payer, ctx.nonce);
  if (existing && existing.state === "pending" && sameAuthorizationContext(existing, ctx)) {
    return existing; // client retry of the same pending payment — idempotent
  }
  if (existing && existing.state !== "pending") {
    logger.warn("x402-settle-seam: replay of a terminal verified row", {
      nonce: ctx.nonce,
      network: ctx.network,
      payer: ctx.payer,
      state: existing.state,
    });
    return null;
  }
  logger.error("x402-settle-seam: nonce_conflict — nonce claimed under divergent authorization context", {
    nonce: ctx.nonce,
    network: ctx.network,
    payer: ctx.payer,
    existing: existing
      ? {
          amountAtomic: existing.amountAtomic,
          asset: existing.asset,
          paymentTx: existing.paymentTx,
        }
      : null,
  });
  if (!existing) {
    // Unique-key conflict reported but nothing readable — treat as the
    // write failure it is (fail-closed, C1).
    throw new Error("verified-payment insert conflict with no existing row");
  }
  return existing;
}

/** Guarded state flip (arc-audit H2): AWAITED — the caller must abort
 *  its side effects (refund record / UsageRecord) when the pending→X
 *  transition loses the CAS to a concurrent drive. Returns the flipped
 *  row, or null on guard failure (logged, flipLoggedAtMs stamped). */
export async function flipVerified(
  store: VerifiedPaymentStore,
  id: string,
  to: "committed" | "refused",
): Promise<VerifiedPaymentRow | null> {
  try {
    const row = await store.transition(id, "pending", to);
    if (row) return row;
    logger.warn("x402-settle-seam: verified_flip_failed — pending row not found or already transitioned", {
      id,
      to,
    });
    await store.markFlipLogged(id, Date.now()).catch(() => {});
    return null;
  } catch (err) {
    logger.warn("x402-settle-seam: verified_flip_failed", {
      id,
      to,
      error: err instanceof Error ? err.message : String(err),
    });
    await store.markFlipLogged(id, Date.now()).catch(() => {});
    return null;
  }
}
