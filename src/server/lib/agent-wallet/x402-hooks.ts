// SLICE-155-4: spend-envelope hooks bound into requirePayment.
// Package middleware calls onBeforeSettle post-verify (payer is
// verified — strongest identity per D6-CONTEXT) pre-settle; returning
// a Response aborts the payment (402 spend_cap). onSettleResult
// settles/releases the reservation — settle-fail frees the cap.
// Enforcer resolved lazily per request → feature-off = zero hooks.

import type { Context } from "hono";
import type {
  PaymentPayload,
  PaymentRequirements,
  PaymentInfo,
} from "@agentbadge/circle-payments";

import {
  applyClampHeaders,
  getSpendEnforcer,
  type EnforceBegin,
} from "./enforcer";
import type { SpendKind } from "./ledger";

const CTX_KEY = "_spendBegun";
const ATOMIC = 1e6;

/** Path → SpendKind for ledger attribution. */
function kindFor(path: string): SpendKind {
  if (path.startsWith("/api/eaas/")) return "eaas";
  if (path.endsWith("/subscribe")) return "subscription";
  return "x402";
}

const refIdFor = (c: Context) =>
  `x402:${c.req.method} ${c.req.path}`;

/**
 * SLICE-234-48: x402 automatic idempotency key from the VERIFIED
 * payment identity `(network,payer,nonce)` — never the static path
 * refId (independent payments on one path must not coalesce). The
 * EIP-3009 nonce is consumable exactly once on-chain, so keying the
 * budget/ledger decision on the same identity aligns both layers.
 * Non-derivable → undefined = honest non-deduped control.
 */
function x402IdemKey(
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements,
): { key: string; payload: unknown } | undefined {
  const raw = paymentPayload.payload as
    | { authorization?: { from?: string; nonce?: string } }
    | undefined;
  const from = raw?.authorization?.from;
  const nonce = raw?.authorization?.nonce;
  const network = requirements.network;
  if (!from || !nonce || !network) return undefined;
  return {
    key: `x402:${network}:${String(from).toLowerCase()}:${nonce}`,
    payload: {
      network,
      payer: String(from).toLowerCase(),
      nonce,
      amount: requirements.amount,
      payTo: requirements.payTo,
    },
  };
}

export interface SpendX402Hooks {
  onBeforeSettle?: (args: {
    c: Context;
    paymentPayload: PaymentPayload;
    requirements: PaymentRequirements;
    payer?: string;
  }) => Promise<Response | void>;
  onSettleResult?: (args: {
    c: Context;
    ok: boolean;
    outcome?: "unknown";
    payment?: PaymentInfo;
    error?: string;
  }) => Promise<void> | void;
}

/** Bound hooks for `requirePayment` — no-ops when feature off. */
export function createSpendX402Hooks(): SpendX402Hooks {
  return {
    onBeforeSettle: async ({ c, paymentPayload, requirements }) => {
      const enforcer = getSpendEnforcer();
      if (!enforcer) return;
      const amountUsd = Number(requirements.amount) / ATOMIC;
      const res = await enforcer.begin(
        c,
        amountUsd,
        kindFor(c.req.path),
        refIdFor(c),
        x402IdemKey(paymentPayload, requirements),
      );
      if (res instanceof Response) return res;
      c.set(CTX_KEY, res);
      // 263-1: caller-visible clamp on the x402 gated path too —
      // preparedHeaders merge into the eventual payment response (D8).
      applyClampHeaders(c, res);
      return;
    },
    onSettleResult: async ({ c, ok, outcome, payment }) => {
      const enforcer = getSpendEnforcer();
      const begun = c.get(CTX_KEY) as EnforceBegin | undefined;
      if (!enforcer || !begun) return;
      await enforcer.complete(
        begun,
        outcome === "unknown" ? "unknown" : ok,
        payment ? Number(payment.amount) / ATOMIC : undefined,
        kindFor(c.req.path),
        refIdFor(c),
        payment?.transaction,
        payment?.network,
      );
    },
  };
}
