/**
 * Sluzen XRPL pilot rail wiring (EPIC-210, D-210-1/D-210-2).
 *
 * Registers GET /api/sluzen-pilot behind SLUZEN_ENABLED — a minimal
 * pilot endpoint paid through Sluzen's x402 facilitator (XRP on XRPL).
 * Flag off → nothing mounted, zero behavior change.
 *
 * The pilot handler is a tiny static-ish payload — deliberately NOT a
 * scan-pack path (D-210-2: we validate the rail, not dynamic pricing).
 */

import type { Hono } from "hono";
import { logger } from "@agentbadge/passport/logger";
import { getConfig } from "../../config/env";
import { opsBearerAuth } from "../middleware/ops-auth";

// Heavy rail deps (@sluzen/sdk → xrpl) are dynamically imported ONLY
// when SLUZEN_ENABLED — the flag must gate import cost too, not just
// route mounting. A static import here loads xrpl's CJS/ESM chain and
// crashes the whole process on Bun before the flag can be read.

const STARTED_AT = Date.now();

function pilotPayload(network: string) {
  return {
    service: "agentbadge",
    rail: "sluzen/xrpl",
    pilot: true,
    network,
    message: `AgentBadge Sluzen pilot — this resource was paid with XRP on ${network}`,
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  };
}

/** Returns true when the route was mounted (SLUZEN_ENABLED + config valid). */
export async function wireSluzenX402(app: Hono): Promise<boolean> {
  const cfg = getConfig().sluzen;
  if (!cfg?.enabled) return false;
  if (!cfg.resourceUrl) {
    logger.error("sluzen-x402: SLUZEN_RESOURCE_URL unset — route not mounted");
    return false;
  }

  const [{ createSluzenGate }, { probeSluzen }] = await Promise.all([
    import("../lib/sluzen/facilitator-gate"),
    import("../lib/sluzen/probe"),
  ]);

  app.get(
    "/api/sluzen-pilot",
    createSluzenGate({
      apiBase: cfg.apiBase,
      resource: cfg.resourceUrl,
      timeoutMs: cfg.timeoutMs,
      handler: () => pilotPayload(cfg.network),
      expectedNetwork: cfg.network,
    }),
  );

  // D-210-4: ops-visible rail health — same bearer gate as /api/payments/health.
  app.get("/api/sluzen-pilot/health", opsBearerAuth(), async (c) => {
    const health = await probeSluzen(cfg);
    return c.json({ rail: "sluzen/xrpl", ...health }, health.status === "up" ? 200 : 503);
  });

  logger.info("sluzen x402 pilot wired", {
    resource: cfg.resourceUrl,
    apiBase: cfg.apiBase,
  });
  return true;
}
