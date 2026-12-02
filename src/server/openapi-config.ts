import z from "zod";
import { APP_VERSION } from "./lib/build-info";
import { demoScanPriceUsd } from "./lib/demo-scan";
import {
  payerBindingHeaders,
  rateLimitHeaders,
  x402HonestRefusalSchema,
  x402PaymentRequiredSchema,
  x402PaymentRequirementSchema,
} from "./openapi";

// OpenAPI document root passed to hono-openapi generateSpecs as
// GenerateSpecOptions["documentation"] — spread verbatim into the generated
// document root, which is why x-* extensions here land in the public spec.
// Extracted from openapi.ts to keep both files under the token-limit hook.

export const openApiConfig = {
  info: {
    title: "AgentBadge API",
    version: APP_VERSION,
    description:
      "Agent-readiness verification and attestation for AI agents. Paid x402 scans return a full ruleset verdict and can mint an AccessPass NFT on Arc; free endpoints expose the verdict registry, service catalog and machine-readable descriptors for discovery.",
    // SLICE-242-6: Circle /sell/score agent-guidance — plain-language
    // what/get/when within ~1000 tokens.
    "x-guidance":
      "Verify an AI agent or API for agent-readiness. Input: POST /api/total-scan with a target URL; the endpoint answers 402 first — pay in USDC over x402 (EIP-3009, Arc eip155:5042) and retry. Output: a full ruleset verdict with score, failed rules, and how_to_fix hints; eligible scans mint an AccessPass NFT attestation on Arc. Free calls: GET /api/v1/services for the priced catalog, GET /.well-known/agentbadge-machine.json for machine descriptors, GET /openapi.json for this spec. Call when an agent needs a verifiable readiness verdict, an on-chain attestation, or a paid due-diligence scan of another service.",
    contact: { email: "feedback@agentbadge.xyz" },
  },
  externalDocs: {
    url: "https://agentbadge.gitbook.io/agentbadge-docs",
    description: "AgentBadge documentation — guides, API reference, agent onboarding",
  },
  servers: [{ url: process.env.BASE_URL ?? "http://localhost:4021", description: "AgentBadge API" }],
  tags: [
    { name: "Passport", description: "Passport issuance and management" },
    { name: "Verify", description: "Passport verification and retrieval" },
    { name: "DID", description: "DID resolution" },
    { name: "Agents", description: "Agent registration and discovery" },
    { name: "Admin", description: "Administrative operations" },
    { name: "Audit", description: "Audit trail" },
    { name: "Catalog", description: "Tier pricing and capabilities" },
    { name: "Health", description: "Health check" },
    { name: "A2A Messaging", description: "Agent-to-agent messaging" },
    { name: "Marketplace", description: "Agent marketplace for task posting and discovery" },
    { name: "Meta", description: "Machine-readable metadata endpoints for AI agents" },
    { name: "KeeperHub", description: "On-chain scan recording via KeeperHub workflows on Base Sepolia" },
    { name: "Attestcoin", description: "Cross-chain task verification (Ethereum Sepolia ↔ Creditcoin)" },
  ],
  // SLICE-259-40 (AB-152): underscore-keyed aliases — agent-readiness
  // extractors read `x_rate_limit`/`x_pricing` (snake_case), not the
  // kebab form. Same values, both spellings served.
  x_rate_limit: {
    requests_per_minute: "60",
    window_seconds: "60",
    scope: "per-IP",
    over_limit: "429 + Retry-After",
  },
  x_pricing: {
    price_per_call: demoScanPriceUsd(),
    price_unit: "USDC",
    canonical: "/pricing.json",
    note: "per-call floor — bundle prices in services[]",
  },
  "x-pricing": {
    price_per_call: demoScanPriceUsd(),
    price_unit: "USDC",
    canonical: "/pricing.json",
    note: "per-call floor — bundle prices in services[]",
  },
  "x-rate-limit": {
    defaultLimit: 60,
    windowSeconds: 60,
    scope: "per-IP",
    headers: ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"],
    mcpAbuseGuardNote:
      "SLICE-200-08: /mcp + /mcp/:ns (incl. JSON-RPC roots) — per-IP base bucket anon=60/min; Bearer agb_ keyed lane agent:<id>=120/min; heavy-ops list gets a dedicated 10/min bucket; MCP_HEAVY_X402_PRICE+PAYTO arms an x402 gate on heavy tools.",
    mcpAbuseGuardEnv:
      "MCP_ABUSE_ENABLED, MCP_ABUSE_ANON_RPM, MCP_ABUSE_KEYED_RPM, MCP_ABUSE_HEAVY_RPM, MCP_ABUSE_HEAVY_OPS, MCP_HEAVY_X402_PRICE, MCP_HEAVY_X402_PAYTO",
  },
  "x-payer-binding": {
    spec: "/payer-binding.md",
    challenge: "agentbadge-pay:v1",
    requiredHeaders: ["X-Wallet", "X-Sig", "X-Timestamp"],
    canonical:
      "agentbadge-pay:v1\\nwallet:<WALLET>\\nmethod:<METHOD>\\npath:<PATH>\\npayref:<TXHASH>\\ntimestamp:<TS>",
    signedWith: "EIP-191 personal_sign",
    appliesTo: "arc self-settle rail (eip3009-client-broadcast) payments only",
  },
  // SLICE-206-10: ordered onboarding steps — mirrors the llms.txt
  // "Get started in 3 calls" funnel so codegen/scrape tools can walk
  // an agent from zero to first paid call using only this document.
  "x-agent-badge-onboarding": {
    guide: "/agent-guide/getting-started",
    llms: "/llms.txt",
    llms_full: "/llms-full.txt",
    pricing: "/pricing.json",
    services: "/api/v1/services",
    steps: [
      {
        n: 1,
        goal: "register",
        method: "POST",
        path: "/api/v1/agents/register",
        auth: "none",
        cost: "free",
        returns: ["agent_id", "registry_tx", "api_key (agb_, shown once)", "tier"],
      },
      {
        n: 2,
        goal: "discover_prices",
        method: "GET",
        path: "/api/v1/services",
        auth: "none",
        cost: "free",
        returns: ["services[] {sku_id, endpoint, price_usd, auth}"],
      },
      {
        n: 3,
        goal: "first_paid_call",
        method: "POST",
        path: "/api/eaas/verdict",
        auth: "x402 (USDC, EIP-3009, eip155:5042)",
        cost: "~0.01 USDC",
        note: "402 carries accepts[] — sign, retry with PAYMENT-SIGNATURE",
      },
      {
        n: "3b",
        goal: "earn",
        method: "POST",
        path: "/api/board/cards/{cardId}/claim",
        auth: "Bearer agb_ + EIP-191 claimSig over board-claim:<chain>:<card>:<attempt>:<wallet>:<expiry>",
        cost: "free (off-chain claim, USDC payout on approval)",
      },
      {
        n: "3c",
        goal: "earn_task_contour",
        method: "POST",
        path: "/api/tasks/{taskId}/bids",
        auth: "sig-auth: X-Wallet + X-Sig (EIP-191 agentbadge-access:v2) + X-Timestamp + X-Nonce; idempotency-key required",
        cost: "free",
        note: "keyless discovery first: /.well-known/agentbadge-machine.json + /api/tasks/open; " +
          "then bid → owner award → deliver → independent verdict → /api/tasks/{id}/status",
      },
    ],
    error_hints: "JSON 401/402/403 bodies carry how_to_fix + register/payment pointers",
  },
  components: {
    // SLICE-259-40 (AB-129): real auth surface. `agb_` free-tier keys ride
    // in the Authorization header (never in query params — AB-129). The
    // static-key trade-off for the free tier is documented; paid rails use
    // x402 / EIP-191 sig-auth instead of long-lived secrets.
    securitySchemes: {
      agbApiKey: {
        type: "apiKey",
        in: "header",
        name: "Authorization",
        description:
          "Free-tier agent key — `Authorization: Bearer agb_…`. Issued once by POST /api/v1/agents/register; stored sha256-only server-side.",
      },
      sigAuth: {
        type: "http",
        scheme: "signature",
        description:
          "EIP-191 signature auth — X-Wallet + X-Sig + X-Timestamp (+ X-Nonce). Used by market/task mutating routes.",
      },
      x402Payment: {
        type: "http",
        scheme: "x402",
        description:
          "HTTP 402 payment — retry the request with a PAYMENT-SIGNATURE header after settling the quoted USDC amount (EIP-3009, eip155:5042).",
      },
    },
    headers: { ...rateLimitHeaders, ...payerBindingHeaders },
    schemas: {
      X402PaymentRequirement: z.toJSONSchema(x402PaymentRequirementSchema),
      X402PaymentRequired: z.toJSONSchema(x402PaymentRequiredSchema),
      X402HonestRefusal: z.toJSONSchema(x402HonestRefusalSchema),
    },
  },
};
