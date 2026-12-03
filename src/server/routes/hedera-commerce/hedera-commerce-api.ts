import { Hono } from "hono";
import {
  eaasEvaluate,
  eaasEvaluateInputSchema,
  marketFeed,
  scanReport,
  scanReportInputSchema,
} from "../../lib/hedera-commerce/handlers";

/**
 * EPIC-283: Hedera x402 commerce namespace.
 * Payment gating is installed by wiring/hedera-commerce.ts; these handlers are
 * deliberately payment-agnostic application logic.
 */
export const hederaCommerceRoutes = new Hono();

async function parseJson(c: { req: { json(): Promise<unknown> } }): Promise<unknown | null> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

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

hederaCommerceRoutes.post("/api/v1/hedera-commerce/scan-report", async (c) => {
  const raw = await parseJson(c);
  const parsed = scanReportInputSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: "invalid_input", issues: parsed.error.issues }, 400);
  }
  const result = await scanReport(parsed.data);
  return c.json(result.body as object, result.status as 200);
});

hederaCommerceRoutes.post("/api/v1/hedera-commerce/eaas-evaluate", async (c) => {
  const raw = await parseJson(c);
  const parsed = eaasEvaluateInputSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: "invalid_input", issues: parsed.error.issues }, 400);
  }
  const result = await eaasEvaluate(parsed.data);
  return c.json(result.body as object, result.status as 200);
});

hederaCommerceRoutes.get("/api/v1/hedera-commerce/market-feed", (c) => {
  const result = marketFeed();
  return c.json(result.body as object, result.status as 200);
});
