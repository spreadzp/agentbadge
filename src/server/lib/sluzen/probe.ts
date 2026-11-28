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
const MAX_BODY_BYTES = 64 * 1024;

// Keyed by apiBase (audit nit: a singleton ignored cfg, first config won)
// + in-flight dedupe so concurrent callers share one probe on cache expiry.
const cachedByBase = new Map<string, { at: number; health: FacilitatorHealth }>();
const inflight = new Map<string, Promise<FacilitatorHealth>>();

async function doProbe(base: string): Promise<FacilitatorHealth> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  let health: FacilitatorHealth;
  try {
    const res = await fetch(`${base}/facilitator/supported`, {
      signal: ctrl.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      health = { status: "down", latencyMs, lastError: `http ${res.status}` };
    } else {
      // 200 with a malformed/oversized body is still a degraded facilitator.
      // byteLength, not content-length: chunked/absent/lying headers must
      // not bypass the cap (the abort timer still bounds the read itself).
      const buf = await res.arrayBuffer().catch(() => null);
      let body: { kinds?: unknown } | null = null;
      let errLabel = "malformed /supported payload";
      if (!buf) errLabel = "unreadable /supported payload";
      else if (buf.byteLength > MAX_BODY_BYTES) errLabel = "oversized /supported payload";
      else {
        try {
          body = JSON.parse(new TextDecoder().decode(buf));
        } catch { /* stays null → malformed */ }
      }
      health = Array.isArray(body?.kinds)
        ? { status: "up", latencyMs, lastError: null }
        : { status: "down", latencyMs, lastError: errLabel };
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
  return health;
}

export async function probeSluzen(cfg: SluzenEnvConfig): Promise<FacilitatorHealth> {
  const base = cfg.apiBase.replace(/\/+$/, "");
  const hit = cachedByBase.get(base);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.health;
  const pending = inflight.get(base);
  if (pending) return pending;
  const p = doProbe(base).then((health) => {
    cachedByBase.set(base, { at: Date.now(), health });
    return health;
  });
  inflight.set(base, p);
  try {
    return await p;
  } finally {
    inflight.delete(base);
  }
}
