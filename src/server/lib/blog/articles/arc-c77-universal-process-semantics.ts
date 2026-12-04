import type { BlogArticle } from "../../blog-data";
import { arcC77UniversalProcessSemanticsContentA } from "./arc-c77-universal-process-semantics.content-a";

export const article: BlogArticle = {
  slug: "arc-c77-universal-process-semantics",
  title: "One Language for Proving Work: a Shipping Crate and a Software Release Through the Same Contracts",
  description:
    "Universal Process Semantics v0.1 - the closing article of the EPIC-235..241 program. Not a second process platform but a shared evidence language over the existing event ledger: contracts, projections and immutable commitment artifacts. Two domains that share nothing - a physical supply chain (400 kg split with six signed measurements, live Arc testnet anchors) and a software development pipeline (commit, CI, review, release) - pass through the same contracts unchanged. Independent cloud verification recomputed every digest from committed bytes without our code, regenerated negative-case evidence byte-identically, and caught a real regression we had mislabeled - fixed same-day and disclosed in full. Four typed negative cases prove the release gate fails loudly. MVP gate report published with caveats in the open.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-12-03",
  dateModified: "2026-12-03",
  tags: [
    "universal-process-semantics",
    "verifiable-compute",
    "state-transition-commitment",
    "software-conformance",
    "supply-chain",
    "epic-241",
  ],
  readingTime: "11 min",
  shortAnswer:
    "Over EPIC-235 through EPIC-241 we built Universal Process Semantics v0.1 - not a second process platform, but a shared evidence language that sits on top of the event ledger we already had. Two very different domains now pass through the same contracts: a physical supply chain (a 400 kg shipment split into 250+150 kg children, with six signed temperature measurements) and a software development pipeline (commit, CI, review, release). Both produce the same kind of immutable, canonical, independently recomputable commitment artifacts. The software half was verified by an independent cloud agent that recomputed every digest from committed bytes without any of our code - and caught a real regression we had mislabeled as pre-existing. The MVP gate of the whole program is green with the caveats printed in the open.",
  heroImage: "/images/blog/arc-c77-universal-process-semantics-hero.webp",
  ogImage: "/images/blog/arc-c77-universal-process-semantics-og.jpeg",
  status: "LIVE",
  technologies: [
    "TypeScript",
    "Bun",
    "RFC 8785 JCS",
    "EIP-712",
    "viem",
    "Zod",
    "Arc testnet",
  ],
  entities: [
    "process-event-projection",
    "state-transition-commitment",
    "workflow-definition",
    "actor-ref",
    "asset-ref",
    "evidence-ref",
    "policy-ref",
    "epic-241",
  ],
  concepts: [
    "shared-evidence-language",
    "recompute-dont-trust",
    "typed-negative-evidence",
    "honest-absence",
    "independent-verification",
    "canonical-json-integrity",
  ],
  topics: [
    "verifiable-compute",
    "trust",
    "agent-economy",
    "supply-chain",
    "software-conformance",
    "arc",
  ],
  capabilities: [
    "software-release-conformance",
    "independent-anchor-verification",
    "cross-domain-process-evidence",
    "negative-case-proof",
  ],
  actions: [
    {
      type: "read",
      label: "Read article (Markdown)",
      url: "https://agentbadge.xyz/blog/arc-c77-universal-process-semantics.md",
    },
    {
      type: "view-demo",
      label: "Software conformance evidence (public repo)",
      url: "https://github.com/spreadzp/agentbadge/tree/main/docs/EPIC-241/evidence",
    },
    {
      type: "view-demo",
      label: "Live split-a replay with measurement rows",
      url: "https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a",
    },
  ],
  qa: [
    {
      question: "What is Universal Process Semantics v0.1?",
      answer:
        "A shared evidence language over the existing event ledger: canonical contracts, explicit event projections with SUPPORTED/PARTIAL/UNSUPPORTED statuses, and immutable StateTransitionCommitment artifacts. Not a second process platform - the ledger stays closed and unchanged.",
    },
    {
      question: "How do a shipment and a software release use the same contracts?",
      answer:
        "Each domain has its own adapter that translates its native inputs into the same ProcessEventProjection type. The release gate checks a machine-readable policy - CI status, review verdict, strict evidence digests, lineage continuity - and mints exactly one immutable commitment when everything is green.",
    },
    {
      question: "What did the independent verifier actually check?",
      answer:
        "It cloned the public repo, regenerated the negative-case evidence byte-identically, recomputed commitmentId/artifactHash/evidenceRoot/policyHash from committed bytes using RFC 8785 JCS plus plain SHA-256/keccak256 with none of our code, recovered the EIP-712 signer independently - and caught one real regression we had mislabeled, fixed same-day.",
    },
  ],
  claims: [
    {
      id: "claim-1",
      text: "Software conformance run passes all eight criteria with a reproducible release commitment (commitmentId 0x67ccdfe2..., artifactHash 0xbd2c5664...).",
      status: "VERIFIED",
      evidence: [
        {
          type: "demo",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPIC-241/evidence/software-conformance-report.json",
        },
      ],
    },
    {
      id: "claim-2",
      text: "Four negative cases fail for distinct typed reasons - NO_ACCEPTING_VERDICT, TRANSITION_NOT_ALLOWED, EVIDENCE_MISMATCH, ACTOR_UNRESOLVED - and none mints a transition candidate.",
      status: "VERIFIED",
      evidence: [
        {
          type: "demo",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPIC-241/evidence/software-negative-cases.json",
        },
      ],
    },
    {
      id: "claim-3",
      text: "Supply-chain custody commitments carrying measurement evidence are anchored on Arc testnet and independently verify as MATCH.",
      status: "VERIFIED",
      evidence: [
        {
          type: "transaction",
          url: "https://testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815",
        },
        {
          type: "transaction",
          url: "https://testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3",
        },
      ],
    },
    {
      id: "claim-4",
      text: "Independent cloud verification recomputed all commitment digests from committed bytes without project code and its single Medium finding was remediated the same day.",
      status: "VERIFIED",
      evidence: [
        {
          type: "demo",
          url: "https://github.com/spreadzp/agentbadge/blob/main/docs/EPIC-241/evidence/devin-prod-verify-2026-12-03.md",
        },
      ],
    },
  ],
  externalLinks: [],
  relatedResources: [
    {
      type: "project",
      label: "AgentBadge production verification surface",
      url: "https://agentbadge.xyz",
    },
    {
      type: "guide",
      label: "Agent guide",
      url: "https://agentbadge.xyz/agent-guide/",
    },
  ],
  content: arcC77UniversalProcessSemanticsContentA,
};
