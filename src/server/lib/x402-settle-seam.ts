/**
 * SLICE-156-1: x402 settle seam for route-level payment checks.
 *
 * Some routes need payment verification AFTER route-scoped work (venue
 * subscribe checks requireVenueAccess first, then settles). Middleware
 * can't express that — this seam does: the route calls it after its own
 * authorization logic and gets {payer, amountAtomic, tx} or null.
 *
 * On null the seam has already stamped a canonical PAYMENT-REQUIRED
 * header on the context (multi-chain accepts via the shared router), so
 * the route's own 402 errorResponse still advertises the payment surface.
 */

import type { Context } from "hono";
import {
  ARC_SELF_SETTLE_SCHEME,
  type PaymentRequirements,
  type PaymentRouter,
} from "@agentbadge/circle-payments";
import {
  logVerifyFailure,
  recordSettled,
  reportSettleFailure,
} from "./x402-settle-seam-effects.js";
import { extractNonce } from "./x402-settle-seam-verified.js";
import { RECEIPT_PULL_LINK } from "./x402-gateway/protocol.js";

export {
  createSettleSeamTwoPhase,
  SettleOutcomeError,
  type PaymentHandle,
  type TwoPhaseSeamOptions,
} from "./x402-settle-seam-two-phase.js";

export interface SettleSeamResult {
  payer: `0x${string}`;
  amountAtomic: string;
  tx?: string;
  sourceChain?: string;
  scheme?: string;
  /** EIP-3009 authorization.nonce / self-settle txHash — the
   *  receipt-pull lookup key (D-282-Q8). */
  nonce?: string;
}

export interface SettleSeamOptions {
  router: PaymentRouter;
  /** Amount in 6-dec base units — getter so env-driven prices stay live */
  amountAtomic: () => string;
  description?: string;
  resourceUrl?: string;
  /** 179-3: bazaar discovery extension merged into the PAYMENT-REQUIRED
   *  header JSON (pass `bazaarExtensionFor(skuId)`). */
  extensions?: Record<string, unknown>;
}

/** Raised when commit()/refuse() is called in the wrong handle state. */
export class SeamStateError extends Error {
  constructor(from: string, op: string) {
    super(`cannot ${op} from state ${from}`);
    this.name = "SeamStateError";
  }
}

interface PaymentPayload {
  x402Version?: number;
  accepted?: PaymentRequirements;
  payload?: Record<string, unknown>;
}

function b64decode<T>(s: string): T | undefined {
  try {
    return JSON.parse(Buffer.from(s, "base64").toString("utf-8")) as T;
  } catch {
    return undefined;
  }
}

const b64encode = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64");

/** Match the client's accepted entry against advertised accepts — same
 *  rules as the package middleware (extra.name disambiguates gateway vs
 *  plain exact on the same scheme+network+asset). */
function matchAccepted(
  payload: PaymentPayload,
  accepts: PaymentRequirements[],
): PaymentRequirements | undefined {
  const accepted = payload.accepted;
  if (!accepted) return undefined;
  return accepts.find(
    (a) =>
      a.scheme === accepted.scheme &&
      a.network === accepted.network &&
      a.asset === accepted.asset &&
      (a.extra?.name ?? undefined) === (accepted.extra?.name ?? undefined),
  );
}

/** txHash the client presented on a self-settle payload. */
function extractSelfSettleTx(payload: PaymentPayload): string | undefined {
  const inner = payload.payload as { txHash?: string } | undefined;
  const outer = (payload as { txHash?: string }).txHash;
  return inner?.txHash ?? outer;
}

export interface VerifiedPayment {
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  payer: `0x${string}`;
  stamp: (error?: string) => void;
  nonce?: string;
  selfSettleTx?: string;
}

/**
 * Phase 1 (shared by atomic + two-phase): parse the payment-signature
 * header, match it against advertised accepts, run router.verify.
 * Returns null with PAYMENT-REQUIRED stamped when the check fails.
 * Exported for x402-settle-seam-two-phase.
 */
export async function verifyPhase(
  c: Context,
  opts: SettleSeamOptions,
): Promise<VerifiedPayment | null> {
  const amount = opts.amountAtomic();
  const accepts = opts.router.acceptsFor(amount);
  const stamp = (error?: string) => {
    c.header(
      "PAYMENT-REQUIRED",
      b64encode({
        x402Version: 2,
        ...(error ? { error } : {}),
        resource: {
          url: opts.resourceUrl ?? c.req.url,
          description: opts.description ?? "Paid resource",
          mimeType: "application/json",
        },
        accepts,
        ...(opts.extensions ? { extensions: opts.extensions } : {}),
      }),
    );
    // x402receipt1 §3: seam-authored 402s advertise the pull too.
    c.header("Link", RECEIPT_PULL_LINK, { append: true });
  };

  const header = c.req.header("payment-signature");
  if (!header) {
    stamp();
    return null;
  }
  const payload = b64decode<PaymentPayload>(header);
  if (!payload || typeof payload !== "object") {
    stamp("Malformed payment-signature");
    return null;
  }
  const requirements = matchAccepted(payload, accepts);
  if (!requirements) {
    stamp("Unsupported payment option");
    return null;
  }

  const verify = await opts.router.verify(payload, requirements);
  if (!verify.isValid) {
    // 242-10: verify-fail is user noise — log only, never alert (D-242-15).
    const reason = verify.invalidReason ?? "Payment verification failed";
    logVerifyFailure(reason, opts.resourceUrl ?? c.req.url);
    stamp(reason);
    return null;
  }
  if (!verify.payer) {
    stamp("Verified without payer");
    return null;
  }
  // 282-2 D-282-Q8: one decode — nonce travels on the verified record
  // through both seams into the handle/result/UsageRecord.
  const selfSettleTx =
    requirements.scheme === ARC_SELF_SETTLE_SCHEME
      ? extractSelfSettleTx(payload)
      : undefined;
  return {
    payload,
    requirements,
    payer: verify.payer as `0x${string}`,
    stamp,
    nonce: extractNonce(payload, requirements, selfSettleTx),
    selfSettleTx,
  };
}

/** Phase 2 (shared): router.settle → SettleSeamResult, or null + stamp.
 *  Exported for x402-settle-seam-two-phase. */
export async function settlePhase(v: VerifiedPayment, opts: SettleSeamOptions) {
  const settle = await opts.router.settle(v.payload, v.requirements);
  if (!settle.success) {
    // 242-10: settle-fail after a valid verify = lost money — log + alert
    // (deduped by reason, 15 min window, see D-242-15).
    const reason = settle.errorReason ?? "Payment settlement failed";
    reportSettleFailure(v, opts, reason);
    v.stamp(reason);
    return null;
  }
  const payer = (settle.payer ?? v.payer) as `0x${string}` | undefined;
  if (!payer) {
    v.stamp("Settled without payer");
    return null;
  }
  recordSettled(v, settle, opts, payer);
  return {
    payer,
    amountAtomic: v.requirements.amount,
    tx: settle.transaction,
    sourceChain: v.requirements.network,
    scheme: v.requirements.scheme,
    nonce: v.nonce,
  } satisfies SettleSeamResult;
}

/** Atomic verify+settle — the original path, unchanged semantics. */
export function createSettleSeam(
  opts: SettleSeamOptions,
): (c: Context) => Promise<SettleSeamResult | null> {
  return async (c) => {
    const v = await verifyPhase(c, opts);
    if (!v) return null;
    return settlePhase(v, opts);
  };
}
