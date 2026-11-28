/**
 * Sluzen XRPL rail config (EPIC-210, D-210-1/D-210-4).
 * Optional — only loaded when SLUZEN_ENABLED=true.
 *
 * Facilitator-mode integration with Sluzen (x402-style, XRP settle on XRPL):
 * unpaid request → facilitatorChallenge → 402; signed retry →
 * facilitatorSettle({handler}) — handler runs BEFORE submit, throw → no charge.
 * Sluzen down/timeout → fail-closed 503 (no challenge caching — nonce is
 * per-request; no rail fallback — masks their outage).
 */

import { booleanFlag, requiredUrl } from "./validators";

export interface SluzenEnvConfig {
  enabled: boolean;
  /** Sluzen facilitator API base (default https://api.sluzen.network). */
  apiBase: string;
  /** Absolute https URL of the registered pilot route (SLUZEN_RESOURCE_URL). */
  resourceUrl: string;
  /** Issuer API key for /admin/calls observability (optional). */
  apiKey?: string;
  /** Fail-closed budget for facilitator calls (SLUZEN_TIMEOUT_MS, default 8000). */
  timeoutMs: number;
  /**
   * CAIP-2 network numeral the registered route lives on (D-210-7:
   * xrpl:0 = mainnet, xrpl:1 = testnet — flipped vs SDK≤1.7.x comments).
   * Derived from apiBase ("testnet" host → xrpl:1); SLUZEN_NETWORK overrides.
   */
  network: string;
}

const DEFAULT_TIMEOUT_MS = 8000;

export function loadSluzen(errors: string[]): SluzenEnvConfig | undefined {
  if (!booleanFlag("SLUZEN_ENABLED")) return undefined;

  const apiBase =
    process.env.SLUZEN_API_BASE ?? "https://api.sluzen.network";
  const resourceUrl = requiredUrl("SLUZEN_RESOURCE_URL", errors);

  const timeoutRaw = process.env.SLUZEN_TIMEOUT_MS;
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    errors.push(
      `Invalid SLUZEN_TIMEOUT_MS: expected positive number, got "${timeoutRaw}"`,
    );
  }

  return {
    enabled: true,
    apiBase,
    resourceUrl: resourceUrl ?? "",
    /** Issuer API key for /admin/calls observability (optional, Guido scope). */
    apiKey: process.env.SLUZEN_API_KEY,
    /** Fail-closed budget for challenge/verify/settle calls. */
    timeoutMs,
    network:
      process.env.SLUZEN_NETWORK ??
      (apiBase.includes("testnet") ? "xrpl:1" : "xrpl:0"),
  };
}
