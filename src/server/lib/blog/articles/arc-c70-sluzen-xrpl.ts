import type { BlogArticle } from "../../blog-data";
import { arcC70SluzenXrplContent } from "./arc-c70-sluzen-xrpl.content";

export const article: BlogArticle = {
  slug: "arc-c70-sluzen-xrpl",
  title:
    "We Put an XRP Paywall on a Live API - and a Script Paid It With Real Money",
  description:
    "EPIC-210 Sluzen XRPL rail, live on agentbadge.xyz: GET /api/sluzen-pilot answers HTTP 402 with a machine-readable PAYMENT-REQUIRED invoice; the caller signs an XRP payment, retries with PAYMENT-SIGNATURE, and the Sluzen facilitator verifies and settles on XRPL testnet (xrpl:1). Replay of a spent signature returns the same txHash. Fail-closed verdicts, no keys on the server, and audit-hardened guards on the payment boundary.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-11-29",
  dateModified: "2026-11-29",
  tags: [
    "x402",
    "xrpl",
    "xrp",
    "sluzen",
    "facilitator",
    "payments",
    "arc",
    "epic-210",
  ],
  readingTime: "7 min",
  shortAnswer:
    "AgentBadge now answers GET /api/sluzen-pilot with HTTP 402 unless the caller has already paid in XRP. The gate does not run a node or verify signatures: it asks the Sluzen facilitator a typed question and believes the answer. Unpaid calls get a machine-readable invoice in the PAYMENT-REQUIRED header (xrpl:1, 1000 drops, issuer destination); paid calls return the resource plus a settled txHash; replayed signatures return the same txHash - dedupe, not a second charge. Verified end-to-end on production with real XRPL testnet transactions.",
  heroImage: "/images/blog/arc-c70-sluzen-xrpl-hero.webp",
  ogImage: "/images/blog/arc-c70-sluzen-xrpl-og.jpeg",
  status: "LIVE",
  technologies: ["TypeScript", "Bun", "Hono", "XRPL", "x402"],
  entities: [
    "sluzen-pilot-route",
    "facilitator-gate",
    "payment-required-header",
    "payment-signature-header",
    "issuer-destination",
    "epic-210",
  ],
  concepts: [
    "x402-payment-flow",
    "facilitator-mode",
    "fail-closed-gate",
    "signature-dedupe",
    "settlement-unknown",
    "network-derivation",
    "payment-boundary-audit",
    "chain-agnostic-rail",
  ],
  topics: [
    "payments",
    "x402",
    "xrpl",
    "agent-economy",
    "arc",
  ],
  capabilities: [
    "402-challenge-with-invoice",
    "payment-signature-settle",
    "replay-dedupe",
    "typed-error-verdicts",
    "no-store-payment-responses",
  ],
  rules: [],
  actions: [
    {
      type: "read",
      label: "Read article (Markdown)",
      url: "https://agentbadge.xyz/blog/arc-c70-sluzen-xrpl.md",
    },
    {
      type: "read",
      label: "Try it: unpaid GET returns a live 402 invoice",
      url: "https://agentbadge.xyz/api/sluzen-pilot",
    },
    {
      type: "read",
      label: "Previous article: process mapping on the ledger",
      url: "https://agentbadge.xyz/blog/arc-c68-process-mapping",
    },
  ],
  qa: [
    {
      question: "What is the Sluzen XRPL pilot on agentbadge.xyz?",
      answer:
        "GET /api/sluzen-pilot is a 402-gated endpoint on agentbadge.xyz that serves its content only after an XRP payment settles. An unsigned request gets a 402 with a PAYMENT-REQUIRED header carrying the machine-readable invoice (x402 v2, network xrpl:1, currency XRP, 1000 drops, destination rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn). The buyer signs an XRPL testnet payment, retries with PAYMENT-SIGNATURE, and the gate settles through the Sluzen facilitator before returning 200 with a PAYMENT-RESPONSE carrying txHash and settleNetwork.",
    },
    {
      question: "What does a facilitator do in an x402 payment flow?",
      answer:
        "The facilitator is a service that verifies payment signatures and settles transactions on the ledger so the origin server never runs a node or holds keys. On agentbadge.xyz the gate calls Sluzen's /facilitator/challenge for unsigned requests and /facilitator/settle for signed ones; Sluzen checks the signature against its route registry, submits the XRP payment on XRPL, and returns a typed verdict plus txHash. The registered resource URL is a string identifier, not a webhook, so the integration needs no inbound connectivity.",
    },
    {
      question: "Is xrpl:0 mainnet or testnet on Sluzen?",
      answer:
        "Since the late-November 2026 API change, xrpl:0 is mainnet and xrpl:1 is testnet (CAIP-2-aligned). Earlier Sluzen docs numbered them the other way; the agentbadge gate never hardcodes the mapping - it reads network from the facilitator response and validates it against a SLUZEN_NETWORK override or a hostname-derived default (api.sluzen.network → xrpl:0, api-testnet.sluzen.network → xrpl:1).",
    },
    {
      question: "Can a replayed payment signature be charged twice?",
      answer:
        "No. Replaying the same PAYMENT-SIGNATURE returns the same settled transaction hash - Sluzen deduplicates on the signature, and a raw replay reason (payment_already_settled) surfaces as a clean typed error rather than a second settlement. Verified on production: a manual settle plus replay returned the same txHash 1AF2B574...ED81.",
    },
    {
      question: "What happens on agentbadge.xyz when the Sluzen facilitator is unreachable?",
      answer:
        "The gate fails closed: an unreachable facilitator yields a typed 503 sluzen_unavailable - never free content. The verdict distinguishes two truths: a handler failure before settlement is resource_unavailable (caller definitely not charged), while a transport failure mid-settle is settlement_unknown (the ledger may or may not have moved). All payment-boundary responses carry Cache-Control: no-store.",
    },
  ],
  claims: [
    {
      id: "c70-pilot-route-live",
      status: "VERIFIED",
      text: "GET /api/sluzen-pilot is live on https://agentbadge.xyz behind the Sluzen facilitator gate: unsigned requests return 402 with a parseable PAYMENT-REQUIRED invoice (x402 v2, network xrpl:1, amount 1000 drops, destination rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn), and signed requests return 200 with PAYMENT-RESPONSE carrying txHash and settleNetwork. Verified 10/10 PASS by scripts/verify-epic-210.sh against production.",
      evidence: [
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/scripts/verify-epic-210.sh",
        },
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/src/server/lib/sluzen/facilitator-gate.ts",
        },
      ],
    },
    {
      id: "c70-real-xrpl-settlement",
      status: "VERIFIED",
      text: "Paid end-to-end ran against production with real XRPL testnet settlement: gate-settled transaction F69ED351FB6E849048A457A3DEEC481D48E6FCDEE97E485BBFD324EA26A797D1 and manual-settled transaction 1AF2B57469BDFDE2E3266B65304838206949C4949DE7DF59A63D118C3C95ED81, both tesSUCCESS to issuer rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn; replay returned the same txHash (dedupe, no second charge).",
      evidence: [
        {
          type: "transaction",
          url: "https://testnet.xrpl.org/transactions/F69ED351FB6E849048A457A3DEEC481D48E6FCDEE97E485BBFD324EA26A797D1",
        },
        {
          type: "transaction",
          url: "https://testnet.xrpl.org/transactions/1AF2B57469BDFDE2E3266B65304838206949C4949DE7DF59A63D118C3C95ED81",
        },
      ],
    },
    {
      id: "c70-fail-closed-guards",
      status: "VERIFIED",
      text: "The gate fails closed and encodes payment-boundary truths: unreachable facilitator → typed 503 sluzen_unavailable (never free content), handler failure → resource_unavailable, mid-settle transport death → settlement_unknown, HEAD → 405 before any settle, oversized signatures → 431, every response Cache-Control: no-store. Findings came from the arc-studio external review (REQUEST CHANGES: 0 critical / 2 high / 6 medium), an internal reviewer round, and a probe-bot sweep - response ledger in docs/EPICS/210-sluzen-xrpl-rail/reviews/.",
      evidence: [
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/src/server/lib/sluzen/facilitator-gate.ts",
        },
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPICS/210-sluzen-xrpl-rail/reviews/sluzen-REVIEW-arc-round2-response.md",
        },
      ],
    },
    {
      id: "c70-network-derivation",
      status: "VERIFIED",
      text: "Sluzen's network numbering is CAIP-2-aligned: xrpl:0 = mainnet, xrpl:1 = testnet - flipped from the October spike docs. The gate never hardcodes it: network is read from facilitator responses and validated against the SLUZEN_NETWORK override or a hostname-derived default (api.sluzen.network → xrpl:0, api-testnet.sluzen.network → xrpl:1).",
      evidence: [
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/src/config/env/sluzen.ts",
        },
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/src/server/lib/sluzen/probe.ts",
        },
      ],
    },
    {
      id: "c70-trial-scope",
      status: "VERIFIED",
      text: "The pilot runs inside a Sluzen issuer-testnet trial claimed 2026-11-28: one active route, XRPL testnet only, price floor 0.001 XRP (1000 drops); the key's original 2026-12-12 expiry was extended through 2027-01-11 by Sluzen after publish. The server stores no payment keys - the buyer signs from their own wallet and settlement lands on issuer rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn, registered on Sluzen's side.",
      evidence: [
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPICS/210-sluzen-xrpl-rail/current.md",
        },
        {
          type: "github",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPICS/210-sluzen-xrpl-rail/evidence/210-1-spike.md",
        },
      ],
    },
  ],
  content: arcC70SluzenXrplContent,
};
