/**
 * GET /api/v1/services — canonical paid-services catalog
 * (EPIC-179 SLICE-179-2). Served from the SKU registry
 * (lib/service-catalog); filters ?surface= and ?q=. Free, no auth,
 * 5min cache. Supersedes /pricing.json and /api/meta/fees (deprecated
 * pointers added there).
 */
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { getConfig } from "../../../config/env";
import {
  allSkus,
  defaultSources,
  freeEntries,
  type ServiceSku,
} from "../../lib/service-catalog";
import { buildPaymentNetworksMetadata } from "../../lib/service-catalog/payment-networks";

export const servicesCatalogRoutes = new Hono();

const surfaceEnum = z.enum([
  "scan",
  "passport",
  "marketplace",
  "keeperhub",
  "eaas",
  "bstock",
  "venue",
  "hedera",
]);

const skuSchema = z.object({
  sku_id: z.string(),
  surface: surfaceEnum,
  name: z.string(),
  description: z.string(),
  price_usd: z.string().nullable(),
  pricing: z.enum(["per_call", "per_bundle", "subscription", "dynamic", "free"]),
  price_native: z
    .object({ amount: z.string(), currency: z.string() })
    .optional(),
  endpoint: z.object({
    method: z.enum(["GET", "POST"]),
    path: z.string(),
  }),
  input_schema: z.record(z.string(), z.unknown()).optional(),
  output_example: z.record(z.string(), z.unknown()).optional(),
  auth: z.enum(["x402", "x402+pass", "wallet-sig", "none"]),
  free_tier: z
    .object({ limit: z.string(), note: z.string() })
    .optional(),
  enabled: z.boolean().optional(),
});

const paymentNetworkSchema = z.object({
  id: z.string(),
  namespace: z.string(),
  reference: z.string(),
  chain_id: z.number().int().optional(),
  name: z.string(),
  environment: z.enum(["mainnet", "testnet", "devnet", "unknown"]),
  role: z.enum([
    "canonical-production",
    "additional-production",
    "optional-testnet",
    "experimental-testnet",
  ]),
  asset: z.object({
    symbol: z.string(),
    address: z.string().optional(),
    token_id: z.string().optional(),
    decimals: z.number().int().optional(),
  }),
  schemes: z.array(z.string()),
  rails: z.array(z.string()),
});

const paymentNegotiationSchema = z.object({
  protocol: z.literal("x402"),
  canonical_source: z.literal("runtime_402_accepts"),
  note: z.string(),
});

const freeEntrySchema = z.object({
  endpoint: z.string(),
  method: z.enum(["GET", "POST"]),
  limit: z.string(),
  note: z.string(),
});

const responseSchema = z.object({
  total: z.number().int(),
  generated_at: z.string(),
  network: z
    .string()
    .describe(
      "Deprecated-compatible legacy field: canonical production payment network. New consumers should use payment_networks plus the authoritative runtime HTTP 402 accepts[].",
    ),
  payment_networks: z
    .array(paymentNetworkSchema)
    .describe(
      "Capability inventory of payment networks/rails supported by this deployment. Not a live per-endpoint payment offer.",
    ),
  payment_negotiation: paymentNegotiationSchema,
  services: z.array(skuSchema),
  free: z.array(freeEntrySchema),
  next_call: z
    .object({
      method: z.string(),
      path: z.string(),
      authorization: z.string().optional(),
      why: z.string(),
    })
    .optional(),
  links: z.object({
    openapi: z.string(),
    llms: z.string(),
    agent_card: z.string(),
    refusal_contract: z.string(),
  }),
});

function baseUrl(): string {
  return process.env.BASE_URL ?? "https://agentbadge.xyz";
}

servicesCatalogRoutes.get(
  "/api/v1/services",
  describeRoute({
    tags: ["Catalog"],
    summary: "Canonical paid-services catalog (ServiceSku registry)",
    description:
      "Machine-readable registry of every paid surface: sku_id (surface:slug), " +
      "canonical USD price, pricing model, endpoint, input_schema, auth, " +
      "free-tier terms. Sources: the same config the x402 middleware resolves " +
      "at request time — 402 accept.amount values are canonical, verify them " +
      "against this catalog. Payment metadata: legacy network is deprecated; " +
      "payment_networks is a capability inventory, while the exact live accepts[] " +
      "for an endpoint/moment is authoritative only in the HTTP 402 response. " +
      "Filters: ?surface=scan|passport|…, ?q=substring. " +
      "Supersedes /pricing.json and /api/meta/fees (deprecated).",
    responses: {
      200: {
        description: "Services catalog",
        content: {
          "application/json": { schema: resolver(responseSchema) },
        },
      },
    },
  }),
  (c) => {
    const surfaceParam = c.req.query("surface");
    const q = c.req.query("q")?.trim().toLowerCase();

    const src = defaultSources();
    let services: ServiceSku[] = allSkus(src);
    if (surfaceParam) {
      const surface = surfaceEnum.safeParse(surfaceParam);
      if (!surface.success) {
        return c.json(
          {
            error: "invalid surface",
            valid: surfaceEnum.options,
          },
          400,
        );
      }
      services = services.filter((s) => s.surface === surface.data);
    }
    if (q) {
      services = services.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q),
      );
    }

    const base = baseUrl();
    const paymentMetadata = buildPaymentNetworksMetadata(
      getConfig().circlePayments,
    );
    return c.json(
      {
        total: services.length,
        generated_at: new Date().toISOString(),
        ...paymentMetadata,
        services,
        free: freeEntries(src),
        // SLICE-179-4: first recommended step — free discovery before
        // any paid call (pattern from GET /catalog next_call).
        next_call: {
          method: "GET",
          path: "/api/scan-packs",
          why: "Free rule-bundle catalog — pick a pack id, then buy it on POST /api/total-scan via x402",
        },
        links: {
          openapi: `${base}/api/specs`,
          llms: `${base}/llms.txt`,
          agent_card: `${base}/.well-known/agent-card.json`,
          refusal_contract: `${base}/api/meta/refusal-contract`,
        },
      },
      200,
      { "Cache-Control": "public, max-age=300" },
    );
  },
);
