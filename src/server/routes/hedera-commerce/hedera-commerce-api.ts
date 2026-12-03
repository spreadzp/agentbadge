import { Hono } from "hono";

/**
 * EPIC-283 SLICE-283-2: minimal paid Hedera commerce probe.
 * Payment gating is installed by wiring/hedera-commerce.ts; this module only
 * contains the post-payment application handler.
 */
export const hederaCommerceRoutes = new Hono();

hederaCommerceRoutes.get("/api/v1/hedera-commerce/ping-paid", (c) =>
  c.json({
    ok: true,
    service: "hedera-commerce",
    probe: "ping-paid",
    rail: "x402-hedera-testnet",
    paid: true,
    ts: new Date().toISOString(),
  }),
);
