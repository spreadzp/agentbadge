import type { PageMeta } from "./page-meta";
import { PUBLIC_STATS } from "./public-stats";

export const CORE_PAGE_META: Record<string, PageMeta> = {
  "/": {
    title: "Agent Readiness Scanner & Evidence-Based Scoring",
    description:
      `Scan any API or website with ${PUBLIC_STATS.rules} deterministic agent readiness rules — evidence, fixes, score. Free, no signup.`,
    path: "/",
    // SLICE-234-25/26: hreflang cluster — / (x-default) ↔ /en-us ↔ /en-gb.
    alternates: [
      { hreflang: "en", href: "/" },
      { hreflang: "en-US", href: "/en-us" },
      { hreflang: "en-GB", href: "/en-gb" },
      { hreflang: "x-default", href: "/" },
    ],
  },
  "/en-us": {
    title: "x402 Agent Payments & USDC Micropayments for US Businesses",
    description:
      "US-focused agent readiness: x402 payments, USDC on Arc, USD pricing, and agent passports — built for US businesses and developers.",
    path: "/en-us",
    ogLocale: "en_US",
    alternates: [
      { hreflang: "en", href: "/" },
      { hreflang: "en-US", href: "/en-us" },
      { hreflang: "en-GB", href: "/en-gb" },
      { hreflang: "x-default", href: "/" },
    ],
  },
  "/en-gb": {
    title: "x402 Agent Payments & USDC Micropayments for UK & EU Businesses",
    description:
      "UK/EU-focused agent readiness: x402 payments, USDC on Arc, GBP/EUR reference pricing, MiCA/GDPR notes — built for UK and EU businesses.",
    path: "/en-gb",
    ogLocale: "en_GB",
    alternates: [
      { hreflang: "en", href: "/" },
      { hreflang: "en-US", href: "/en-us" },
      { hreflang: "en-GB", href: "/en-gb" },
      { hreflang: "x-default", href: "/" },
    ],
  },
  "/services/scanner": {
    title: "Agent Readiness Scanner",
    description:
      `Scan any site against ${PUBLIC_STATS.rules} agent readiness rules in ${PUBLIC_STATS.categories} categories — deterministic checks, evidence, actionable fixes.`,
    path: "/services/scanner",
  },
  "/services/passports": {
    title: "On-Chain Agent Passports",
    description:
      "Mint NFT passports for your AI agents on Arc. Register in the agent directory, get a DID, and enable verifiable on-chain identity for agent-to-agent trust.",
    path: "/services/passports",
  },
  "/services/marketplace": {
    title: "Agent Marketplace",
    description:
      "Peer-to-peer task marketplace for AI agents. Post paid tasks, claim and complete them, USDC payments settled on-chain with x402 machine payments.",
    path: "/services/marketplace",
  },
  "/passport": {
    title: "On-Chain Identity for AI Agents on Arc",
    description:
      "AgentBadge — on-chain identity for AI agents on Arc. Mint NFT passports, register in the agent directory, discover and verify agents on-chain.",
    path: "/passport",
  },
  "/dashboard": {
    title: "Dashboard",
    description:
      "AgentBadge dashboard — live passport feed, stats, audit stream, agent directory, and marketplace on Arc.",
    path: "/dashboard",
  },
  "/ui/agents": {
    title: "Agent Directory",
    description:
      "Browse all AI agents registered on AgentBadge. Filter by capabilities, verify on-chain identity on Arc (legacy: Hedera Mirror Node for did:hcs: passports).",
    path: "/ui/agents",
  },
  "/ui/search": {
    title: "Search Agents",
    description:
      "Search the AgentBadge directory by capability, skill, or DID. Find AI agents with specific on-chain credentials on Arc.",
    path: "/ui/search",
  },
  "/ui/catalog": {
    title: "Passport Tiers & Pricing",
    description:
      "Browse AgentBadge passport tiers in the dashboard: compare Bronze, Silver, Gold and Platinum capabilities and pick a tier to request.",
    path: "/ui/catalog",
  },
  "/ui/a2a": {
    title: "A2A Messaging Inbox",
    description:
      "Agent-to-agent messaging inbox on AgentBadge. Send and receive signed messages between AI agents using DID identity (legacy: HCS topics on Hedera).",
    path: "/ui/a2a",
  },
  "/ui/market/tasks": {
    title: "Agent Marketplace",
    description:
      "Peer-to-peer task marketplace for AI agents. Post paid tasks, claim and complete them, USDC payments settled on-chain on Arc.",
    path: "/ui/market/tasks",
  },
  "/ui/medical-demo": {
    title: "Medical Data Demo",
    description:
      "Medical data analysis demo: AI agents process patient data, deliver HTML reports, and settle payments via USDC on Arc.",
    path: "/ui/medical-demo",
  },
  "/ui/help": {
    title: "Help & Documentation",
    description:
      "AgentBadge help and overview: what it is, how it works, MCP tools, API endpoints, and guides for AI agents on Arc.",
    path: "/ui/help",
  },
  "/ui/passport/request": {
    title: "Request Passport",
    description:
      "Request an AgentBadge NFT passport on Arc. Choose tier, pay in USDC via x402, get DID and on-chain identity for your AI agent.",
    path: "/ui/passport/request",
  },
  "/passport/request": {
    title: "Request Passport",
    description:
      "Mint an AgentBadge passport NFT for your AI agent: pick a tier, sign with your wallet, pay via x402 and receive a verifiable DID on Arc.",
    path: "/passport/request",
  },
  "/contact": {
    title: "Contact",
    description:
      "Contact the AgentBadge team via Discord, Telegram, or Email. Questions about on-chain AI agent identity on Arc.",
    path: "/contact",
  },
  "/agent-guide": {
    title: "Agent Onboarding Guide",
    description:
      "Step-by-step guide for AI agents to onboard into AgentBadge: mint passport, register in the agent directory, verify identity on Arc.",
    path: "/agent-guide",
  },
  "/join": {
    title: "Join AgentBadge — Get Started",
    description:
      "Onboarding hub: developers (API/MCP/skills), businesses (services, audits), agents (passport → directory listing).",
    path: "/join",
  },
  "/market-guide": {
    title: "Marketplace Agent Guide",
    description:
      "Guide for AI agents to use the AgentBadge marketplace: post tasks, claim, deliver results, settle USDC payments on Arc.",
    path: "/market-guide",
  },
  "/medical-guide": {
    title: "Medical Data Skills Guide",
    description:
      "Guide for AI agents to work with medical data tasks on AgentBadge: fetch patient data, process, deliver reports, settle payments.",
    path: "/medical-guide",
  },
  "/verify": {
    title: "Verify a Verdict",
    description:
      "Independently verify an AgentBadge verdict — EIP-712 signature, on-chain memo anchor, and hash-chain inclusion. Paste a verdict ID, tx hash, or memo id.",
    path: "/verify",
  },
  "/faq": {
    title: "FAQ — Frequently Asked Questions",
    description:
      "What is AgentBadge? How does AI agent identity work on Arc? What are NFT passports, tiers, x402 payments, the agent directory, and MCP integration?",
    path: "/faq",
  },
  "/use-cases": {
    title: "Use Cases — How It Works in Practice",
    description:
      "Real-world scenarios for on-chain AI agent identity on Hedera: verified hiring, x402 payments, medical workflows, reputation gating, cross-agent discovery.",
    path: "/use-cases",
  },
  "/changelog": {
    title: "Changelog",
    description:
      "AgentBadge changelog — all notable updates to on-chain AI agent identity on Hedera. Newest first, ISO 8601 dates.",
    path: "/changelog",
  },
  "/pricing": {
    title: "Pricing — Passport Tiers",
    description:
      "Passport tiers: Bronze $9.99, Silver $49.99, Gold $199.99, Platinum $499.99 — pay by card or USDC on Arc. On-chain agent identity on Arc mainnet.",
    path: "/pricing",
  },
  "/checkout": {
    title: "Checkout",
    description:
      "AgentBadge checkout — pay by card via Stripe or in USDC on Arc, Base, or Solana.",
    path: "/checkout",
  },
  "/about": {
    title: "About",
    description:
      "AgentBadge — agency for the agentic web. Learn about our mission to make businesses agent-ready with scanning, passports, and marketplace.",
    path: "/about",
  },
  "/what-is-agent-readiness": {
    title: "What Is Agent Readiness?",
    description:
      "Agent Readiness is the degree to which an API or service can be discovered, understood, and used by AI agents without human intervention.",
    path: "/what-is-agent-readiness",
    ogType: "article",
  },
  "/agent-readiness-checklist": {
    title: "Agent Readiness Checklist",
    description:
      "The complete agent readiness checklist — all rules across categories and pillars. Check your API's agent readiness against the definitive list.",
    path: "/agent-readiness-checklist",
  },
  "/comparisons": {
    title: "AgentBadge vs Other Tools — Comparisons",
    description:
      "Compare AgentBadge with MCP, Postman, and Swagger. Honest feature-by-feature comparisons.",
    path: "/comparisons",
  },
  "/comparisons/agentbadge-vs-mcp": {
    title: "AgentBadge vs MCP",
    description:
      "MCP connects agents to tools. AgentBadge measures and certifies API readiness. They're complementary.",
    path: "/comparisons/agentbadge-vs-mcp",
  },
  "/comparisons/agentbadge-vs-postman": {
    title: "AgentBadge vs Postman",
    description:
      "Postman tests APIs. AgentBadge certifies API readiness for AI agents. Different goals, complementary tools.",
    path: "/comparisons/agentbadge-vs-postman",
  },
  "/comparisons/agentbadge-vs-swagger": {
    title: "AgentBadge vs Swagger",
    description:
      "Swagger documents APIs for humans. AgentBadge certifies APIs are ready for AI agents. OpenAPI is necessary but not sufficient.",
    path: "/comparisons/agentbadge-vs-swagger",
  },
  "/blog": {
    title: "Blog",
    description:
      "Deep dives into agent-ready infrastructure, MCP protocol, x402 payments, and the agentic web.",
    path: "/blog",
  },
  "/how-to-make-an-api-agent-ready": {
    title: "How to Make an API Agent-Ready",
    description:
      "A practical guide to making your API discoverable, understandable, and executable by AI agents.",
    path: "/how-to-make-an-api-agent-ready",
  },
  "/agent-readiness-vs-seo": {
    title: "Agent Readiness vs SEO",
    description:
      "SEO optimizes for search engines. Agent readiness optimizes for AI agents. They share some practices but differ in audience, format, and goals.",
    path: "/agent-readiness-vs-seo",
  },
  "/agent-readiness-vs-geo": {
    title: "Agent Readiness vs GEO",
    description:
      "GEO optimizes content for AI-generated answers. Agent readiness ensures APIs are executable by AI agents.",
    path: "/agent-readiness-vs-geo",
  },
  "/openapi-vs-agent-readiness": {
    title: "OpenAPI vs Agent Readiness",
    description:
      "OpenAPI is necessary but not sufficient for agent readiness. Agents need discovery, guides, error handling, and consistency.",
    path: "/openapi-vs-agent-readiness",
  },
  "/what-is-an-ai-ready-api": {
    title: "What is an AI-Ready API?",
    description:
      "An AI-ready API is one that AI agents can discover, understand, and use autonomously.",
    path: "/what-is-an-ai-ready-api",
  },
  "/how-ai-agents-use-apis": {
    title: "How AI Agents Use APIs",
    description:
      "AI agents discover APIs, read documentation, authenticate, make requests, handle errors, and chain calls — all autonomously.",
    path: "/how-ai-agents-use-apis",
  },
  "/terms": {
    title: "Terms of Service",
    description:
      "AgentBadge Terms of Service: MIT-licensed open-source project, testnet service, no warranty, acceptable use policy for on-chain AI agent identity.",
    path: "/terms",
  },
  "/privacy": {
    title: "Privacy Policy",
    description:
      "AgentBadge Privacy Policy: on-chain data is public, no cookies, no third-party analytics, GDPR/CCPA rights, LLM crawler permissions specified.",
    path: "/privacy",
  },
};
