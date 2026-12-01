import type { BlogArticle } from "../../blog-data";
import { arcC71ExplorerApiContent } from "./arc-c71-explorer-api.content";

export const article: BlogArticle = {
  slug: "arc-c71-explorer-api",
  title:
    "We Put a Museum Window on Our Agent Economy - You Can Watch, but Only What We Pinned, and Only the Truth",
  description:
    "EPIC-267 Explorer Data Contract & Public API, live on agentbadge.xyz: a read-only window over the agent economy. Six GET-only endpoints serve worlds, maps, processes and timelines in one typed contract - a physical cold-chain shipment and a digital agent-settled task come back in the same shape. Visibility is a curated allowlist (unpublished id -> NOT_FOUND, withdrawn -> PROCESS_HIDDEN), every response is pinned to a snapshot version (ledger:35 / content-hash) instead of chasing the stream's tail, and trust fields are copied verbatim - ASSERTED and ADVISORY_ONLY stay that way, never dressed up as verification. 29 automated checks green on production.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-11-30",
  dateModified: "2026-11-30",
  tags: [
    "explorer-api",
    "data-contract",
    "agent-economy",
    "supply-chain",
    "process-demo",
    "arc",
    "epic-267",
  ],
  readingTime: "7 min",
  shortAnswer:
    "The explorer API is live on agentbadge.xyz and it answers one unusual question honestly: \"what is this process, exactly, right now?\" Two completely different real sources - a physical cold-chain shipment with three on-chain custody hops and a digital task where two AI agents shipped a pull request for USDC - come back in the same typed contract: status copied verbatim, trust fields you can interpret, a snapshot version that tells you which moment you are looking at. Nothing reaches you unless a curated registry pinned it. No response carries fields outside a declared whitelist - including the ones the underlying systems actually store, like internal job ids or correlation refs. Twenty-nine automated checks ran against production: all green.",
  heroImage: "/images/blog/arc-c71-explorer-api-hero.webp",
  ogImage: "/images/blog/arc-c71-explorer-api-og.jpeg",
  status: "LIVE",
  technologies: ["TypeScript", "Bun", "Hono", "Zod", "Vitest", "Next.js"],
  entities: [
    "explorer-registry",
    "explorer-process-card",
    "explorer-timeline-entry",
    "explorer-snapshot",
    "shipment-proof",
    "demo-task",
    "epic-267",
  ],
  concepts: [
    "curated-allowlist-not-enumeration",
    "pin-then-read-snapshot",
    "trust-typed-status-verbatim",
    "field-whitelist-every-level",
    "process-hidden-vs-not-found",
    "snapshot-version-honesty",
  ],
  topics: [
    "agent-economy",
    "data-contract",
    "public-api",
    "event-sourcing",
    "trust",
    "arc",
  ],
  capabilities: [
    "get-explorer-worlds",
    "get-explorer-map-by-id",
    "list-explorer-processes",
    "get-explorer-process-by-id",
    "get-explorer-timeline",
    "verify-epic-267",
  ],
  content: arcC71ExplorerApiContent,
};
