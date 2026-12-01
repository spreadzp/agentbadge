/**
 * SLICE-238-4 cases 3,4,8,9 (behavioral layer): the verification service
 * must reject for the SPECIFIC reason each case names — never a generic
 * failure. Harness mirrors candidate-verification.test.ts (237-2): real
 * dogfood fixture events → real adapter → buildCandidate, one tampered
 * field per case.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createActorResolver } from "../../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../../src/server/lib/process/projections/types";
import {
  buildCandidate,
  TransitionCandidateSchema,
  type TransitionCandidate,
} from "../../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../../src/server/lib/process/commitment/verification";
import {
  VERIFICATION_REJECTION,
  type PolicyLookupPort,
} from "../../../src/server/lib/process/commitment/verification-types";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
const POLICY_DEF = {
  policyId: "delivery-accept",
  version: "1",
  requiredEvidenceTypes: ["gps", "temperature", "signature"],
  allowedTransitions: ["supply-chain.paid>supply-chain.verified"],
};
const POLICY_DEF_HASH = portableDigest(
  DIGEST_DOMAIN_SEPARATORS.POLICY,
  POLICY_DEF,
).value;

const DIR = `${import.meta.dirname}/../fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];
const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
const verifyFixture = events.find(
  (e) => e.kind === "verify" && e.seq === 6,
)!;
eventById.set(verifyFixture.idempotencyKey!, {
  ...verifyFixture,
  payload: { ...verifyFixture.payload, policyRef: POLICY },
});

const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      new Map<string, ActorIdentityRow>(
        [ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" }]),
      ).get(w) ?? null,
  },
  erc8004: { get: async () => undefined, list: async () => [] },
  defaultChainId: CHAIN,
});
const registry = createAdapterRegistry([
  createSupplyChainAdapter({ resolver, chainId: CHAIN }),
]);

const handoffEvent = events.find(
  (e) => e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
)!;
const payEvent = events.find(
  (e) => e.source === "supply_chain" && e.kind === "pay" && e.seq === 5,
)!;
const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

async function dogfoodCandidate(): Promise<TransitionCandidate> {
  const handoffP = await registry.project(handoffEvent);
  const verifyP = await registry.project({
    ...verifyFixture,
    payload: { ...verifyFixture.payload, policyRef: POLICY },
  });
  const payP = await registry.project(payEvent);
  const r = buildCandidate(verifyP, {
    hopEventRefs: [refOf(handoffP)],
    evidenceRefs: handoffEvent.payload?.evidence,
    relatedSettlementRefs: [refOf(payP)],
  });
  if (!r.ok) throw new Error("fixture candidate must build");
  return r.candidate;
}
const tampered = (
  c: TransitionCandidate,
  over: Record<string, unknown>,
): TransitionCandidate => TransitionCandidateSchema.parse({ ...c, ...over });

const policies = (
  binding: { definition: unknown; policyHash: string } | null = {
    definition: POLICY_DEF,
    policyHash: POLICY_DEF_HASH,
  },
): PolicyLookupPort => ({ get: async () => binding });

const makeDeps = (
  over: Record<string, unknown> = {},
): Parameters<typeof verifyCandidate>[1] => ({
  events: { get: async (ref) => eventById.get(ref.id) ?? null },
  verdicts: { project: (ev) => registry.project(ev) },
  resolver,
  policies: policies(),
  chainId: CHAIN,
  ...over,
});
const reject = async (c: TransitionCandidate, deps = makeDeps()) => {
  const r = await verifyCandidate(c, deps);
  expect(r.verdict).toBe("REJECTED");
  if (r.verdict !== "REJECTED") throw new Error("must reject");
  return r.reasons.map((x) => x.code);
};

describe("negative case 3 — missing evidence is its own rejection", () => {
  it("evidence ref absent from the ledger event → EVIDENCE_MISSING", async () => {
    const c = await dogfoodCandidate();
    const codes = await reject(c, makeDeps({
      events: {
        get: async (ref: { id: string }) => {
          const ev = eventById.get(ref.id) ?? null;
          if (!ev || ev.kind !== "handoff") return ev;
          return { ...ev, payload: { ...ev.payload, evidence: [] } };
        },
      },
    }));
    expect(codes).toContain(VERIFICATION_REJECTION.EVIDENCE_MISSING);
  });
});

describe("negative case 4 — wrong hash is its own rejection", () => {
  it("content bytes hash ≠ declared digest → EVIDENCE_MISMATCH", async () => {
    const c = await dogfoodCandidate();
    // the declared hash stays the attested one — but the bytes the
    // evidence port serves keccak to something else
    const codes = await reject(c, makeDeps({
      evidenceBytes: { get: async () => new TextEncoder().encode("tampered bytes") },
    }));
    expect(codes).toContain(VERIFICATION_REJECTION.EVIDENCE_MISMATCH);
    expect(codes).not.toContain(VERIFICATION_REJECTION.EVIDENCE_MISSING);
  });
});

describe("negative case 8 — forbidden transition is its own rejection", () => {
  it("from→to pair outside the domain transition table → TRANSITION_NOT_ALLOWED", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, { fromState: "supply-chain.offered" });
    const codes = await reject(broken);
    expect(codes).toContain(VERIFICATION_REJECTION.TRANSITION_NOT_ALLOWED);
    // a generic 'invalid' would pass nothing — the specific code must be there
  });
});

describe("negative case 9 — policy hash mismatch is its own rejection", () => {
  it("bound hash disagrees with the definition → POLICY_HASH_MISMATCH", async () => {
    const c = await dogfoodCandidate();
    const codes = await reject(c, makeDeps({
      policies: policies({
        definition: POLICY_DEF,
        policyHash: `0x${"ff".repeat(32)}`,
      }),
    }));
    expect(codes).toEqual(
      expect.arrayContaining([VERIFICATION_REJECTION.POLICY_HASH_MISMATCH]),
    );
    expect(codes).not.toContain(VERIFICATION_REJECTION.EVIDENCE_MISSING);
  });

  it("policy binding absent entirely → POLICY_HASH_MISMATCH, not a crash", async () => {
    const c = await dogfoodCandidate();
    const codes = await reject(c, makeDeps({ policies: policies(null) }));
    expect(codes).toContain(VERIFICATION_REJECTION.POLICY_HASH_MISMATCH);
  });
});
