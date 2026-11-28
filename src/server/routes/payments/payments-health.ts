/**
 * SLICE-160-2 (EPIC-160): GET /api/payments/health — the single
 * "are payments alive?" ops point.
 *
 * Aggregates: rail health (exact/gateway depend on the facilitator
 * probe; arc is self-settle → configured = healthy), facilitator
 * probe result (in-band cached, one impl in *-probe.ts), gateway
 * transfer lag from the crosschain store, and the 24h failure
 * ledger rollup. Auth: METRICS_BEARER_TOKEN like /metrics (D4-160).
 * Side-effect: refreshes facilitatorUp + gatewayTransfersPending
 * gauges (in-band updates, no background process).
 */

import { Hono } from "hono";
import type { FailureStore } from "@agentbadge/circle-payments";
import { opsBearerAuth } from "../../middleware/ops-auth";
import type { CrosschainPaymentsStore } from "../../lib/crosschain-payments";
import type { FacilitatorHealth } from "../../lib/circle-payments-probe";
import {
  facilitatorUp,
  gatewayTransfersPending,
} from "../../metrics/payments";

export type { FacilitatorHealth };

const DAY_MS = 24 * 3600e3;

export interface PaymentsHealthDeps {
  /** Gateway rail advertised (cfg.gateway) */
  gatewayEnabled: boolean;
  /** Arc self-settle rail enabled — configured counts as healthy */
  arcEnabled: boolean;
  /** 156-1 rail probe — static flag or live getter */
  gatewayProbeUp: boolean | (() => boolean);
  /** Crosschain settle-attribution store (gateway pending) */
  crosschainStore?: CrosschainPaymentsStore;
  /** Fulfillment-failure ledger */
  failureStore: FailureStore;
  /** Cached in-band facilitator probe — one impl, see *-probe.ts */
  facilitatorProbe: () => Promise<FacilitatorHealth>;
  /** Gauge label value — default "facilitator", wiring passes host */
  facilitatorTarget?: string;
  /** EPIC-210: optional Sluzen XRPL rail probe (pings {apiBase}/facilitator/supported). */
  sluzenProbe?: () => Promise<FacilitatorHealth>;
}

function flag(v: boolean | (() => boolean)): boolean {
  return typeof v === "function" ? v() : v;
}

export function createPaymentsHealthRoutes(deps: PaymentsHealthDeps) {
  const app = new Hono();
  const target = deps.facilitatorTarget ?? "facilitator";

  app.get("/api/payments/health", opsBearerAuth(), async (c) => {
    // Promise.resolve().then(...) so a synchronously-throwing impl is
    // treated the same as a rejecting one — /health must never die on a
    // bad probe (review 210-5 nit).
    const probe = (fn: () => Promise<FacilitatorHealth>) =>
      Promise.resolve()
        .then(fn)
        .catch(
          (e): FacilitatorHealth => ({
            status: "down",
            latencyMs: null,
            lastError: e instanceof Error ? e.message : String(e),
          }),
        );
    const facilitator = await probe(deps.facilitatorProbe);
    const facUp = facilitator.status === "up";
    facilitatorUp.set({ target }, facUp ? 1 : 0);

    const pending = deps.crosschainStore?.pending() ?? [];
    gatewayTransfersPending.set(pending.length);
    const settledAts = (deps.crosschainStore?.list() ?? [])
      .map((e) => e.settledAt)
      .filter((t): t is number => typeof t === "number");
    // reduce, not Math.max(...arr) — spread throws RangeError on large ledgers.
    const lastSettleAgeSec =
      settledAts.length > 0
        ? Math.max(0, Math.floor((Date.now() - settledAts.reduce((a, b) => Math.max(a, b))) / 1000))
        : null;

    const entries = await deps.failureStore.list();
    const cutoff = Date.now() - DAY_MS;
    const ats = entries
      .map((f) => (f.at ? Date.parse(f.at) : NaN))
      .filter((t) => !Number.isNaN(t));
    const last24h = ats.filter((t) => t >= cutoff).length;
    const lastFailure =
      ats.length > 0 ? new Date(ats.reduce((a, b) => Math.max(a, b))).toISOString() : null;

    // Rails: exact + gateway both depend on the facilitator; arc is
    // self-settle → configured counts as healthy. Disabled rails
    // report false but never drag `ok` down.
    // Optional pilot-rail probe — a throwing impl must never kill /health.
    const sluzen = deps.sluzenProbe ? await probe(deps.sluzenProbe) : undefined;

    const rails = {
      exact: facUp,
      gateway: deps.gatewayEnabled ? facUp && flag(deps.gatewayProbeUp) : false,
      arc: deps.arcEnabled,
      // Pilot rail (EPIC-210): reported but never drags `ok` down.
      ...(sluzen ? { sluzen: sluzen.status === "up" } : {}),
    };
    const ok =
      rails.exact &&
      (!deps.gatewayEnabled || rails.gateway) &&
      (!deps.arcEnabled || rails.arc);

    return c.json({
      ok,
      rails,
      facilitator,
      ...(sluzen ? { sluzen } : {}),
      gateway: {
        pendingTransfers: pending.length,
        lastSettleAgeSec,
      },
      failures: { last24h, lastFailure },
      time: new Date().toISOString(),
    });
  });

  return app;
}
