import type { BlogArticle } from "../../blog-data";
import { arcC76PhysicalMeasurementContentA } from "./arc-c76-physical-measurement.content-a";
import { arcC76PhysicalMeasurementContentB } from "./arc-c76-physical-measurement.content-b";

export const article: BlogArticle = {
  slug: "arc-c76-physical-measurement",
  title: "The Thermometer Can't Grade Itself: Six Signed Readings You Can Recompute",
  description:
    "EPIC-240 physical measurement, live in production: signed MeasurementObservation artifacts with strict sequence and previous-hash chain, server-assessed immutable trust levels, content-addressed public artifact reads, measurement-to-evidence adapters, sandboxed document bytes, and a synthetic cold-chain dogfood whose six DEVIN-TEST readings can be recomputed without our database. Two custody commitments carrying measurement evidence are anchored on Arc testnet and independently verify as MATCH. The audit and independent verification found real defects - missing abuse resistance, a positive-ingest proof gap, and a CSP overwrite - fixed before publication and owner-verified green.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-12-03",
  dateModified: "2026-12-03",
  tags: [
    "physical-measurement",
    "signed-artifacts",
    "supply-chain",
    "verifiable-compute",
    "evidence",
    "epic-240",
  ],
  readingTime: "10 min",
  shortAnswer:
    "EPIC-239 taught our ledger what physical objects are and where they came from. EPIC-240 answers the next question: what happened to those objects while they moved? Not 'the API says the temperature was fine' - a signed measurement artifact with a strict sequence chain, a server-assessed trust level, a content hash anyone can recompute, and a public path into custody evidence and testnet anchors. In the live dogfood, six synthetic temperature readings form a verifiable chain. Five are linked into the public shipment replay of the 400 kg parent and its 250 kg / 150 kg children. Two custody commitments that include those measurement hashes are anchored on Arc testnet and independently verify as MATCH. The independent production verifier also found real problems: missing abuse resistance, a verification gap around positive ingest, and a CSP overwrite that could turn evidence bytes into same-origin active content. Those were fixed, re-verified, and then the owner ran the production verification runbook green.",
  heroImage: "/images/blog/arc-c76-physical-measurement-hero.webp",
  ogImage: "/images/blog/arc-c76-physical-measurement-og.jpeg",
  status: "LIVE",
  technologies: [
    "TypeScript",
    "Bun",
    "Hono",
    "Postgres",
    "Prisma",
    "viem",
    "EIP-191",
    "RFC 8785 JCS",
  ],
  entities: [
    "measurement-observation",
    "measurement-ingest",
    "artifact-store",
    "document-artifact",
    "device-trust-registry",
    "state-transition-commitment",
    "epic-240",
  ],
  concepts: [
    "server-assessed-trust",
    "strict-sequence-chain",
    "content-addressed-artifact",
    "canonical-json-integrity",
    "evidence-ref-adapter",
    "hostile-content-handling",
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
    "signed-measurement-ingest",
    "measurement-artifact-verification",
    "measurement-evidence-refs",
    "document-byte-integrity",
    "independent-anchor-verification",
  ],
  actions: [
    {
      type: "read",
      label: "Read article (Markdown)",
      url: "https://agentbadge.xyz/blog/arc-c76-physical-measurement.md",
    },
    {
      type: "view-demo",
      label: "Live split-a replay with measurement rows",
      url: "https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a",
    },
    {
      type: "view-demo",
      label: "Sequence-6 measurement artifact",
      url: "https://agentbadge.xyz/api/v1/artifacts/0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629",
    },
  ],
  qa: [
    {
      question: "What is EPIC-240 physical measurement?",
      answer:
        "A measurement rail that turns physical-world readings into signed, canonical, content-addressed artifacts with strict sequence ordering, server-assessed trust and a public path into custody evidence.",
    },
    {
      question: "Why can't the thermometer grade itself?",
      answer:
        "The device can sign the reading, but the verifier-side server decides what that signature is worth from the device registry. Payload trustLevel remains sender-declared audit data; assessedTrustLevel is assigned once at ingest and stored immutably.",
    },
    {
      question: "Can a third party verify the measurements without the database?",
      answer:
        "Yes. Public artifacts can be downloaded by digest; the verifier recomputes artifactHash, recovers the EIP-191 signer, compares it with the registry address, and walks the sequence/previousRecordHash chain. The article evidence chain verifies allPass for sequence 1 through 6.",
    },
  ],
  claims: [
    {
      id: "claim-1",
      text: "Six synthetic DEVIN-TEST measurement artifacts form a valid public chain from sequence 1 through 6.",
      status: "VERIFIED",
      evidence: [
        {
          type: "demo",
          url: "https://agentbadge.xyz/api/v1/artifacts/0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629",
        },
      ],
    },
    {
      id: "claim-2",
      text: "The split-a public replay exposes signed measurement rows with assessedTrustLevel SIGNED_DEVICE and explicit DEVIN-TEST markers.",
      status: "VERIFIED",
      evidence: [
        {
          type: "demo",
          url: "https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a",
        },
      ],
    },
    {
      id: "claim-3",
      text: "Two custody commitments containing measurement evidence are anchored on Arc testnet and independently verify as MATCH.",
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
      text: "The owner-run production verification runbook passed 15 checks with zero failures and one intentional skip on the read-only path.",
      status: "VERIFIED",
      evidence: [
        {
          type: "test",
          url: "https://agentbadge.xyz/blog/arc-c76-physical-measurement.md",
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
  content: arcC76PhysicalMeasurementContentA + arcC76PhysicalMeasurementContentB,
};
