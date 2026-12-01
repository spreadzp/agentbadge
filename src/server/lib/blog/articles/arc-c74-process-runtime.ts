import type { BlogArticle } from "../../blog-data";
import { arcC74ProcessRuntimeContent } from "./arc-c74-process-runtime.content";

export const article: BlogArticle = {
  slug: "arc-c74-process-runtime",
  title:
    "The Driver Died Mid-Shipment. Twice. The Process Finished Anyway.",
  description:
    "EPIC-245 process runtime core, live in production: a durable execution journal owns multi-step agent work, and the runtime is just a replaceable worker reading it. Crash recovery was the design promise - production delivered the proof uninvited when the driver died twice mid-shipment and both times the journal resumed with zero re-executed steps. 0.01 USDC through a real ERC-8183 escrow on Arc testnet, exact to the cent (0.0097 provider + 0.0003 protocol fee), independently checkable on-chain. Before any of it ran: nine rounds of independent adversarial security audit, 2 critical and 6 high findings down to zero - and the two bugs that mattered most were still found only by the live dogfood. Sagas 1987, Helland 2012, and the £48.65M TSB lesson the industry forgot twice.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-12-01",
  dateModified: "2026-12-01",
  tags: [
    "process-runtime",
    "durable-execution",
    "execution-journal",
    "saga-pattern",
    "idempotency",
    "epic-245",
  ],
  readingTime: "9 min",
  shortAnswer:
    "We rebuilt how our agents execute multi-step work: instead of one synchronous function call carrying a shipment from offer to payment, a durable execution journal now owns the process, and the runtime is just a replaceable worker that reads it. The design promise was crash recovery; the production proof arrived uninvited when the driver process died twice mid-shipment on live infrastructure, and both times the process resumed from the journal and finished - offer, acceptance, handoff, escrow payment, verification. 0.01 USDC through a real ERC-8183 escrow on Arc testnet, exact to the cent (0.0097 to the provider, 0.0003 protocol fee), independently checkable on-chain. An independent adversarial audit went nine rounds against the runtime - 2 critical and 6 high findings down to zero. The two bugs that mattered most were found neither by tests nor by the audit: the live dogfood caught them.",
  heroImage: "/images/blog/arc-c74-process-runtime-hero.webp",
  ogImage: "/images/blog/arc-c74-process-runtime-og.jpeg",
  status: "LIVE",
  technologies: [
    "TypeScript",
    "Bun",
    "Hono",
    "Postgres",
    "viem",
    "ERC-8183",
    "Vitest",
  ],
  entities: [
    "execution-journal",
    "process-runtime",
    "sweeper",
    "supply-chain-adapter",
    "erc-8183-escrow",
    "epic-245",
  ],
  concepts: [
    "durable-execution",
    "structural-idempotency",
    "journal-is-the-process",
    "crash-recovery-by-design",
    "fail-closed",
    "plan-derived-money",
    "contour-isolation",
  ],
  topics: [
    "verifiable-compute",
    "trust",
    "agent-economy",
    "escrow",
    "arc",
  ],
  capabilities: [
    "durable-process-journal",
    "idempotent-command-dispatch",
    "sweeper-lease-recovery",
    "escrow-executor-adapter",
  ],
  externalLinks: [
    {
      platform: "devto",
      url: "https://dev.to/spread2009/the-driver-died-mid-shipment-twice-the-process-finished-anyway-4i06",
    },
  ],
  content: arcC74ProcessRuntimeContent,
};
