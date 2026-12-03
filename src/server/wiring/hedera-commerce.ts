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

export interface HederaCommerceWiringDeps {
  config?: HederaCommerceEnvConfig;
  /** Test injection: prebuilt SDK runtime, usually backed by a mock facilitator. */
  x402?: HederaX402;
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
    const x402 = deps.x402 ?? await createHederaX402({
      network: cfg.network,
      facilitatorUrl: cfg.facilitatorUrl,
      asset: cfg.asset,
      payTo: cfg.payTo,
    });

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
      }),
    );
    app.route("/", hederaCommerceRoutes);
    wiredApps.add(app);
    logger.info("hedera-commerce wired: /api/v1/hedera-commerce/ping-paid", {
      network: cfg.network,
      asset: cfg.asset,
      priceAtomic: cfg.priceAtomic,
    });
    return true;
  } catch (error) {
    logger.error("hedera-commerce: initialization failed; namespace offline", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
