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
   * Derived from apiBase for known sluzen hosts only (see KNOWN_HOST_NETWORKS);
   * any other host requires explicit SLUZEN_NETWORK.
   */
  network: string;
}

const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 30_000;

// URL.hostname keeps IPv6 brackets; ::ffff:127.0.0.1 is IPv4-mapped loopback.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "[::ffff:127.0.0.1]"]);
// Network numeral is derived ONLY for hosts we actually know (audit M3 —
// no substring matching); anything else requires explicit SLUZEN_NETWORK.
const KNOWN_HOST_NETWORKS: Record<string, string> = {
  "api.sluzen.network": "xrpl:0",
  "api-testnet.sluzen.network": "xrpl:1",
};

export function loadSluzen(errors: string[]): SluzenEnvConfig | undefined {
  if (!booleanFlag("SLUZEN_ENABLED")) return undefined;

  const apiBase =
    process.env.SLUZEN_API_BASE ?? "https://api.sluzen.network";
  const resourceUrl = requiredUrl("SLUZEN_RESOURCE_URL", errors);

  // apiBase must be plain https (an http facilitator lets a network-position
  // attacker rewrite payTo in the challenge). http:// allowed only for
  // loopback facilitator mocks in tests/local dev.
  let apiHost = "";
  try {
    const u = new URL(apiBase);
    apiHost = u.hostname;
    const loopback = LOOPBACK_HOSTS.has(u.hostname);
    if ((u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) ||
        u.username || u.password) {
      errors.push(
        `Invalid SLUZEN_API_BASE: must be https without userinfo (http allowed on loopback only), got "${apiBase}"`,
      );
    }
  } catch {
    errors.push(`Invalid SLUZEN_API_BASE: not a URL, got "${apiBase}"`);
  }

  const timeoutRaw = process.env.SLUZEN_TIMEOUT_MS;
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : DEFAULT_TIMEOUT_MS;
  // Clamp range (audit M6): values >2^31 silently become ~1ms in runtimes,
  // and a sub-second budget makes the rail permanently 503 either way.
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    errors.push(
      `Invalid SLUZEN_TIMEOUT_MS: expected integer ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}, got "${timeoutRaw}"`,
    );
  }

  const networkRaw = process.env.SLUZEN_NETWORK;
  const network = networkRaw ?? KNOWN_HOST_NETWORKS[apiHost];
  if (!network) {
    errors.push(
      `SLUZEN_NETWORK required for unrecognized SLUZEN_API_BASE host "${apiHost}" (CAIP-2 xrpl:N numeral)`,
    );
  } else if (!/^xrpl:\d+$/.test(network)) {
    errors.push(`Invalid SLUZEN_NETWORK: expected xrpl:N, got "${network}"`);
  }

  return {
    enabled: true,
    apiBase,
    resourceUrl: resourceUrl ?? "",
    /** Issuer API key for /admin/calls observability (optional, Guido scope). */
    apiKey: process.env.SLUZEN_API_KEY,
    /** Fail-closed budget for challenge/verify/settle calls. */
    timeoutMs,
    network: network ?? "",
  };
}
