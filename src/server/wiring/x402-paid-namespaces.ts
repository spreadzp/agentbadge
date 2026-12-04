// EPIC-283: composition seam for independent x402-paid API namespaces.
// Keeps server/index.ts below max-lines while preserving registration order.

import type { Hono } from "hono";
import type { CirclePaymentsRuntime } from "../lib/circle-payments";
import { wireX402Gateway } from "./x402-gateway";
import { wireHederaCommerce } from "./hedera-commerce";

export async function wireX402PaidNamespaces(
  app: Hono,
  deps: { runtime?: CirclePaymentsRuntime } = {},
): Promise<void> {
  // EPIC-223 SLICE-223-5: /api/v1/* pilots behind gateway middleware
  // (no-op unless X402_GATEWAY_ENABLED).
  wireX402Gateway(app, { runtime: deps.runtime });
  // EPIC-283 SLICE-283-2: Hedera x402 paid namespace
  // (no-op unless X402_HEDERA_ENABLED).
  await wireHederaCommerce(app);
}
