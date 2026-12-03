// SLICE-234-48: enforcer module singleton + clamp headers extracted
// from enforcer.ts (300-line guard). Pure wiring, no payment logic.

import type { Context } from "hono";

import type { EnforceBegin, SpendEnforcer } from "./enforcer-types";

let _enforcer: SpendEnforcer | null = null;


/** Called by wiring when AGENT_WALLET_ENABLED — off = gates pass-through. */
export function initSpendEnforcer(e: SpendEnforcer | null): void {
  _enforcer = e;
}
export function getSpendEnforcer(): SpendEnforcer | null {
  return _enforcer;
}

/**
 * EPIC-263-1: caller-visible clamp (draft §5 MUST) — appends
 * X-Spend-Clamped/-Effective-Usd/-Requested-Usd onto the FINAL
 * response. `c.header` either mutates an existing c.res (post-next())
 * or lands in preparedHeaders merged into the next response — in both
 * cases downstream headers/status are preserved (D8). Emitted only on
 * an actual clamp — never `X-Spend-Clamped:false` on ordinary spends.
 */
export function applyClampHeaders(c: Context, begun: EnforceBegin): void {
  if (begun.clamped !== true || !begun.entry) return;
  c.header("X-Spend-Clamped", "true");
  c.header("X-Spend-Effective-Usd", String(begun.entry.amountUsd));
  c.header("X-Spend-Requested-Usd", String(begun.requestedAmountUsd));
}


