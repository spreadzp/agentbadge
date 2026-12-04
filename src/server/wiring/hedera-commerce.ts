// EPIC-283 SLICE-283-2: Hedera x402 commerce namespace.
// Feature-local failure policy: invalid config or facilitator initialization
// leaves /api/v1/hedera-commerce offline while unrelated routes stay up.

import type { Hono } from "hono";
import { logger } from "@agentbadge/passport/logger";
import {
  createHederaX402,
  type HederaX402,
} from "@agentbadge/x402-hedera";
import { getConfig } from "../../config/env";
import type { HederaCommerceEnvConfig } from "../../config/env/hedera-commerce-types";
import { hederaCommerceRoutes } from "../routes/hedera-commerce/hedera-commerce-api";
import { createHederaEvidenceStore } from "../lib/hedera-commerce/evidence-postgres";
import type { HederaEvidenceStore } from "../lib/hedera-commerce/evidence";
import { createSettlementEvidenceHook } from "../lib/hedera-commerce/settlement-hook";
import { startHederaEvidenceSweeper } from "../lib/hedera-commerce/reconcile";
import { HEDERA_SKU_PRICES_ATOMIC } from "../lib/hedera-commerce/skus";
import { estimateScanUnits, priceForUnits, type UsageStore } from "../lib/hedera-commerce/metering";
import { getSharedUsageStore, setSharedUsageStore } from "../lib/hedera-commerce/usage-store";
import { createUsageRecorderMiddleware } from "../lib/hedera-commerce/usage-recorder";
import { bazaarExtensionFor } from "../lib/service-catalog/bazaar";

export interface HederaCommerceWiringDeps {
  config?: HederaCommerceEnvConfig;
  /** Test injection: prebuilt SDK runtime, usually backed by a mock facilitator. */
  x402?: HederaX402;
  evidenceStore?: HederaEvidenceStore;
  usageStore?: UsageStore;
  startEvidenceSweeper?: boolean;
}

const wiredApps = new WeakSet<Hono>();

export async function wireHederaCommerce(
  app: Hono,
  deps: HederaCommerceWiringDeps = {},
): Promise<boolean> {
  if (wiredApps.has(app)) return false;

  const cfg = deps.config ?? getConfig().hederaCommerce;
  if (!cfg.enabled) return false;
  if (cfg.configError) {
    logger.error("hedera-commerce: invalid config; namespace offline", {
      error: cfg.configError,
    });
    return false;
  }
  if (!cfg.payTo) {
    logger.error("hedera-commerce: missing payTo; namespace offline", {});
    return false;
  }

  try {
    const evidenceStore = deps.evidenceStore ?? createHederaEvidenceStore();
    const usageStore = deps.usageStore ?? getSharedUsageStore();
    setSharedUsageStore(usageStore);
    const onPaymentSettled = createSettlementEvidenceHook(evidenceStore);
    const x402 = deps.x402 ?? await createHederaX402({
      network: cfg.network,
      facilitatorUrl: cfg.facilitatorUrl,
      asset: cfg.asset,
      payTo: cfg.payTo,
    }, {
      hooks: { onPaymentSettled },
    });
    if (deps.x402) x402.resourceServer.onAfterSettle(onPaymentSettled);

    app.use(
      "/api/v1/hedera-commerce/*",
      x402.middleware({
        "GET /api/v1/hedera-commerce/ping-paid": {
          accepts: [{
            scheme: "exact",
            network: cfg.network,
            price: {
              amount: cfg.priceAtomic,
              asset: cfg.asset,
            },
            payTo: cfg.payTo,
            maxTimeoutSeconds: 60,
          }],
          description: "AgentBadge Hedera commerce liveness probe",
          mimeType: "application/json",
        },
        "POST /api/v1/hedera-commerce/scan-report": {
          accepts: [{
            scheme: "exact",
            network: cfg.network,
            price: async (context) => {
              const body = context.adapter.getBody ? await context.adapter.getBody() : undefined;
              const input = body && typeof body === "object" ? body as { bundles?: unknown } : {};
              const bundles = Array.isArray(input.bundles)
                ? input.bundles.filter((bundle): bundle is string => typeof bundle === "string").slice(0, 5)
                : undefined;
              return {
                amount: priceForUnits(estimateScanUnits({ bundles })),
                asset: cfg.asset,
              };
            },
            payTo: cfg.payTo,
            maxTimeoutSeconds: 60,
            // Upfront settlement is deliberate for the metered scan: even a
            // paid-but-failed scan must leave a UsageRecord with opCompleted=false.
            extra: { paymentFlow: "upfront" },
          }],
          description: "Agent-readiness scan report paid in HBAR on Hedera",
          mimeType: "application/json",
          extensions: bazaarExtensionFor("hedera:scan-report"),
        },
        "POST /api/v1/hedera-commerce/eaas-evaluate": {
          accepts: [{
            scheme: "exact",
            network: cfg.network,
            price: { amount: HEDERA_SKU_PRICES_ATOMIC.eaasEvaluate, asset: cfg.asset },
            payTo: cfg.payTo,
            maxTimeoutSeconds: 60,
          }],
          description: "Evaluation-as-a-Service policy evaluation paid in HBAR on Hedera",
          mimeType: "application/json",
          extensions: bazaarExtensionFor("hedera:eaas-evaluate"),
        },
        "GET /api/v1/hedera-commerce/market-feed": {
          accepts: [{
            scheme: "exact",
            network: cfg.network,
            price: { amount: HEDERA_SKU_PRICES_ATOMIC.marketFeed, asset: cfg.asset },
            payTo: cfg.payTo,
            maxTimeoutSeconds: 60,
          }],
          description: "Timestamped deterministic service catalog snapshot paid in HBAR on Hedera",
          mimeType: "application/json",
          extensions: bazaarExtensionFor("hedera:market-feed"),
        },
      }),
    );
    app.use("/api/v1/hedera-commerce/scan-report", createUsageRecorderMiddleware(usageStore));
    app.route("/", hederaCommerceRoutes);
    wiredApps.add(app);
    if (deps.startEvidenceSweeper !== false) startHederaEvidenceSweeper(evidenceStore);
    logger.info("hedera-commerce wired: /api/v1/hedera-commerce/ping-paid", {
      network: cfg.network,
      asset: cfg.asset,
      priceAtomic: cfg.priceAtomic,
      evidenceStore: evidenceStore.kind,
      usageStore: usageStore.kind,
    });
    return true;
  } catch (error) {
    logger.error("hedera-commerce: initialization failed; namespace offline", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
