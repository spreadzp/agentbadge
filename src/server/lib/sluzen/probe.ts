/**
 * Sluzen facilitator health probe (EPIC-210, D-210-4).
 * Pings GET {apiBase}/facilitator/supported — cheap, unauthenticated,
 * read-only. Mirrors the cached in-band probe pattern of
 * lib/circle-payments-probe.ts (no background process, TTL cache).
 */

import type { SluzenEnvConfig } from "../../../config/env/sluzen";
import type { FacilitatorHealth } from "../circle-payments-probe";

const CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;

let cached: { at: number; health: FacilitatorHealth } | undefined;

export async function probeSluzen(cfg: SluzenEnvConfig): Promise<FacilitatorHealth> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.health;
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  let health: FacilitatorHealth;
  try {
    const base = cfg.apiBase.replace(/\/+$/, "");
    const res = await fetch(`${base}/facilitator/supported`, {
      signal: ctrl.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      health = { status: "down", latencyMs, lastError: `http ${res.status}` };
    } else {
      // 200 with a malformed body is still a degraded facilitator.
      const body = (await res.json().catch(() => null)) as { kinds?: unknown } | null;
      health = Array.isArray(body?.kinds)
        ? { status: "up", latencyMs, lastError: null }
        : { status: "down", latencyMs, lastError: "malformed /supported payload" };
    }
  } catch (e) {
    health = {
      status: "down",
      latencyMs: Date.now() - started,
      lastError: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
  cached = { at: Date.now(), health };
  return health;
}
