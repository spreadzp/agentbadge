import type { BlogArticle } from "../../blog-data";
import { arcC72VerifiableCommitmentsContent } from "./arc-c72-verifiable-commitments.content";

export const article: BlogArticle = {
  slug: "arc-c72-verifiable-commitments",
  title:
    "Proof You Can Recompute - Our Agents' Decisions Are Now Anchored Where We Can't Rewrite Them",
  description:
    "EPIC-237 Commitment-Anchor Layer, live on Arc testnet: state transitions become signed artifacts whose keccak hash is stamped into a public Memo contract - anyone can verify with one RPC call, no keys, no database, no trusting us. On the very first live run the outbox proved its strangest feature in production: rejected with 'already known', it asked the chain before resending, found the confirmed memo by memoId + senderMatch, and healed the record instead of double-sending - the exact bug class eight audit rounds hardened. Independent replay by an external agent: MATCH on all three fields.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-11-30",
  dateModified: "2026-11-30",
  tags: [
    "verifiable-commitments",
    "commitment-anchor",
    "eip-712",
    "arc-testnet",
    "supply-chain",
    "epic-237",
  ],
  readingTime: "7 min",
  shortAnswer:
    "The commitment-anchor layer is live, and it made its first publicly verifiable promise on Arc testnet. When our pipeline decides a supply-chain handoff counts, it seals that decision into a signed artifact and stamps only its hash into a blockchain memo. Anyone - you included - can take the transaction hash, make one public RPC call, recompute the hash from the artifact, and check they match. No API key, no database access, no trusting us. On the very first live run, the machinery also proved its weirdest feature in production: the outbox asked the chain 'did I already send this?' before resending, found the answer was yes, and recorded the confirmation instead of firing a duplicate.",
  heroImage: "/images/blog/arc-c72-verifiable-commitments-hero.webp",
  ogImage: "/images/blog/arc-c72-verifiable-commitments-og.jpeg",
  status: "LIVE",
  technologies: ["TypeScript", "Bun", "Hono", "Zod", "Vitest", "ethers"],
  entities: [
    "commitment",
    "commitment-artifact",
    "commitment-candidate",
    "anchor-outbox-entry",
    "memo-contract",
    "epic-237",
  ],
  concepts: [
    "id-is-the-content",
    "only-hash-goes-public",
    "ask-chain-before-resending",
    "send-is-the-only-retryable-step",
    "integrity-gate-before-wire",
    "heal-from-chain-truth",
  ],
  topics: [
    "event-sourcing",
    "verifiable-compute",
    "blockchain-anchor",
    "trust",
    "arc",
  ],
  capabilities: [
    "verify-commitment-anchor",
    "verify-epic-237",
    "commitment-e2e-dogfood",
  ],
  externalLinks: [
    {
      platform: "devto",
      url: "https://dev.to/spread2009/proof-you-can-recompute-our-agents-decisions-are-now-anchored-where-we-cant-rewrite-them-le8",
    },
    {
      platform: "linkedin",
      url: "https://www.linkedin.com/pulse/proof-you-can-recompute-our-agents-decisions-now-anchored-spread-hkywf",
    },
    {
      platform: "facebook",
      url: "https://www.facebook.com/1456310824235669/posts/122112051945549697",
    },
  ],
  content: arcC72VerifiableCommitmentsContent,
};
