import type { BlogArticle } from "../../blog-data";
import { arcC75AssetLineageContent } from "./arc-c75-asset-lineage.content";

export const article: BlogArticle = {
  slug: "arc-c75-asset-lineage",
  title: "400 Kilograms, Two Children, Four Anchors: Asset Lineage You Can Recompute",
  description:
    "EPIC-239 asset lineage, live in production: a universal asset registry gives physical objects a provable family tree - every split an append-only provenance edge with exact decimal mass conservation enforced inside the write transaction (250 + 150 = 400, or nothing is written). The adversarial pre-audit found a real counterfeiting bug: split the same parent twice and mint 17 kg of children out of 10 kg of parent - now structurally impossible, proven by parity tests on two database backends. Live proof: one 400 kg batch split into 250 + 150 in the production database, custody transitions sealed with EIP-712, four Arc testnet anchors - and an independent cloud verifier with no database access recomputed every hash to MATCH. The lineage tree is publicly readable right now, no account needed.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-12-03",
  dateModified: "2026-12-03",
  tags: [
    "asset-lineage",
    "provenance",
    "mass-conservation",
    "supply-chain",
    "verifiable-compute",
    "epic-239",
  ],
  readingTime: "9 min",
  shortAnswer:
    "Our ledger already knew how to say what happened - offer, handoff, payment, verdict. It could not say what things are - and it definitely could not prove that the 250 kg of salmon in the processing plant and the 150 kg in the restaurant both came out of the same 400 kg parent batch, with nothing printed out of thin air along the way. EPIC-239 adds a universal asset registry underneath the process ledger: every physical batch gets a stable identity, every split becomes an append-only provenance edge, and exact decimal mass conservation is enforced inside the same database transaction that writes the split - 250 + 150 equals 400, or nothing is written at all. The lineage tree is publicly readable, and each child's custody transition is sealed with EIP-712 and anchored to Arc testnet, where a third party - who never touched our database - recomputed the hashes and got four out of four matches. The adversarial pre-audit found a real counterfeiting bug: you could split the same parent twice and mint 17 kg of child assets out of 10 kg of parent. That bug is now structurally impossible, and the regression tests prove it on two database backends.",
  heroImage: "/images/blog/arc-c75-asset-lineage-hero.webp",
  ogImage: "/images/blog/arc-c75-asset-lineage-og.jpeg",
  status: "LIVE",
  technologies: [
    "TypeScript",
    "Bun",
    "Hono",
    "Postgres",
    "Prisma",
    "viem",
    "EIP-712",
  ],
  entities: [
    "asset-registry",
    "asset-relationship",
    "split-operation",
    "lineage-tree",
    "state-transition-commitment",
    "epic-239",
  ],
  concepts: [
    "mass-conservation-invariant",
    "consumptive-single-use-split",
    "provenance-edge",
    "bounded-honesty",
    "leak-checked-projection",
    "recompute-dont-trust",
  ],
  topics: [
    "verifiable-compute",
    "trust",
    "agent-economy",
    "supply-chain",
    "arc",
  ],
  capabilities: [
    "asset-split-merge",
    "lineage-replay-api",
    "commitment-anchoring",
    "independent-anchor-verification",
  ],
  externalLinks: [],
  content: arcC75AssetLineageContent,
};
