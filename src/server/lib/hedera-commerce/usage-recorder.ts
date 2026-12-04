/** SLICE-283-6: post-handler usage recorder for the upfront-settled scan-report SKU. */

import type { MiddlewareHandler } from "hono";
import { logger } from "@agentbadge/passport/logger";
import { buildUsageRecord, unitsForPrice, type UsageStore } from "./metering";
import { popSettlementFact, usageCorrelationKey } from "./usage-correlation";

const SCAN_REPORT_PATH = "/api/v1/hedera-commerce/scan-report";
const SCAN_REPORT_SKU = "hedera:scan-report";

async function responseJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await response.clone().json();
    return body && typeof body === "object" ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function createUsageRecorderMiddleware(store: UsageStore): MiddlewareHandler {
  return async (c, next) => {
    let handlerError: unknown;
    let response: Response | null = null;
    try {
      await next();
      response = c.res;
    } catch (error) {
      handlerError = error;
    }

    if (c.req.method === "POST" && c.req.path === SCAN_REPORT_PATH) {
      const paymentHeader = c.req.header("payment-signature") || c.req.header("x-payment");
      const settlement = paymentHeader ? popSettlementFact(usageCorrelationKey(paymentHeader)) : null;
      if (settlement?.skuId === SCAN_REPORT_SKU) {
        const body = response ? await responseJson(response) : null;
        const actualUnits = typeof body?.rulesEvaluated === "number" ? body.rulesEvaluated : null;
        const opCompleted = !handlerError && response?.status === 200 && actualUnits != null;
        const record = buildUsageRecord({
          evidenceRef: settlement.txId,
          skuId: settlement.skuId,
          payer: settlement.payer,
          paidAmountAtomic: settlement.paidAmountAtomic,
          estimatedUnits: unitsForPrice(settlement.paidAmountAtomic),
          actualUnits,
          opCompleted,
        });

        try {
          await store.insert(record);
        } catch (error) {
          // Store implementations are expected to be non-throwing, but metering must
          // never break a paid response even if a memory/test double is not.
          logger.error("hedera usage: recorder failed", {
            evidenceRef: settlement.txId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    if (handlerError) throw handlerError;
  };
}
