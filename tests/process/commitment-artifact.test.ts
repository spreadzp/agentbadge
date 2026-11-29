/**
 * SLICE-237-3: createCommitment — the immutable artifact. The rail is
 * the same real one as 237-1/237-2: dogfood fixture events →
 * production supply-chain adapter → buildCandidate → verifyCandidate
 * (real ledger/actor/policy ports) → ACCEPTED → createCommitment.
 * Signing uses the REAL createCommitmentSigner (EIP-712, ethers
 * Wallet) with a test-only key — deterministic RFC-6979 signatures,
 * which is what the determinism AC needs.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keccak256, toBytes } from "viem";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import {
  artifactHashOf,
  commitmentKeyOf,
  evidenceRootOf,
  StateTransitionCommitmentSchema,
  type StateTransitionCommitment,
} from "../../src/server/lib/process/commitment/artifact";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import {
  createCommitmentSigner,
  verifyCommitmentSignature,
} from "../../src/server/lib/process/commitment/commitment-signer";
import {
  createJsonCommitmentStore,
  createMemoryCommitmentStore,
} from "../../src/server/lib/process/commitment/store";
import { canonicalJson } from "../../src/server/lib/eaas/verdict";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
/** Test-only signing key — never a real env key (Landmine). */
const TEST_KEY = `0x${"11".repeat(32)}`;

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

const DIR = `${import.meta.dirname}/fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];
const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
// 237-10 (H-3): the accepting-verdict check re-projects what the ledger
// serves — the fixture verify ran UNDER a policy, so the SoT view
// carries policyRef (idempotencyKey unchanged → refs still resolve).
eventById.set(
  events.find((e) => e.kind === "verify" && e.seq === 6)!.idempotencyKey!,
  {
    ...events.find((e) => e.kind === "verify" && e.seq === 6)!,
    payload: {
      ...events.find((e) => e.kind === "verify" && e.seq === 6)!.payload,
      policyRef: POLICY,
    },
  },
);


const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      (new Map<string, ActorIdentityRow>(
        [ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" }]),
      )).get(w) ?? null,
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
const verifyEvent = events.find(
  (e) => e.source === "supply_chain" && e.kind === "verify" && e.seq === 6,
)!;
const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

/** The REAL accepted result — full verification on the dogfood rail. */
async function dogfoodAccepted() {
  const handoffP = await registry.project(handoffEvent);
  const verifyP = await registry.project({
    ...verifyEvent,
    payload: { ...verifyEvent.payload, policyRef: POLICY },
  });
  const payP = await registry.project(payEvent);
  const built = buildCandidate(verifyP, {
    hopEventRefs: [refOf(handoffP)],
    evidenceRefs: handoffEvent.payload?.evidence,
    relatedSettlementRefs: [refOf(payP)],
  });
  if (!built.ok) throw new Error("fixture candidate must build");
  const r = await verifyCandidate(built.candidate, {
    events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
    resolver,
    policies: {
      get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
    },
    chainId: CHAIN,
  });
  if (r.verdict !== "ACCEPTED") throw new Error("fixture must verify");
  return r;
}

const signer = createCommitmentSigner(TEST_KEY, CHAIN);
const deps = () => ({ signer, store: createMemoryCommitmentStore() });

describe("createCommitment (SLICE-237-3)", () => {
  it("happy path: ACCEPTED candidate → artifact valid against the 235-8 schema", async () => {
    const accepted = await dogfoodAccepted();
    const r = await createCommitment(accepted, deps());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const parsed = StateTransitionCommitmentSchema.safeParse(r.artifact);
    expect(parsed.success).toBe(true);
    const a = r.artifact;
    const c = accepted.candidate;
    expect(a.schema).toBe("state-transition-commitment/1");
    expect(a.commitmentId).toEqual({
      namespace: "agentbadge:commitment",
      referenceType: "id",
      value: commitmentKeyOf(c),
    });
    expect(a.subjectAssetRef).toEqual(c.subjectAssetRef);
    expect(a.fromState).toBe(c.fromState);
    expect(a.toState).toBe(c.toState);
    expect(a.causationEventRefs).toEqual(c.causationEventRefs);
    expect(a.relatedSettlementRefs).toEqual(c.relatedSettlementRefs);
    expect(a.verificationResult).toBe("ACCEPTED");
    expect(a.verifierVersion).toBe("0.1.0");
    expect(a.policyHash.value).toBe(POLICY_DEF_HASH);
  });

  it("evidenceRoot is SHA-256 over JCS of the sorted unique evidence hashes", async () => {
    const accepted = await dogfoodAccepted();
    const r = await createCommitment(accepted, deps());
    if (!r.ok) throw new Error("must create");
    const expected = portableDigest(
      DIGEST_DOMAIN_SEPARATORS.EVIDENCE_ROOT,
      [...new Set(accepted.candidate.evidenceRefs.map((e) => e.hash))].sort(),
    );
    expect(r.artifact.evidenceRoot).toEqual(expected);
    expect(r.artifact.evidenceRoot.domainSeparator).toBe(
      "agentbadge.evidence-root",
    );
    expect(r.artifact.evidenceRoot.hashAlgorithm).toBe("SHA-256");
    expect(r.artifact.evidenceRoot.value).toBe(evidenceRootOf(accepted.candidate).value);
  });

  it("commitmentId is the D-237-Q5 dedup key — sha256 of the canonical 4-tuple", async () => {
    const accepted = await dogfoodAccepted();
    const c = accepted.candidate;
    const expected =
      "0x" +
      createHash("sha256")
        .update(
          canonicalJson({
            subjectAssetRef: c.subjectAssetRef,
            fromState: c.fromState,
            toState: c.toState,
            causationEventRefs: c.causationEventRefs,
          }),
          "utf8",
        )
        .digest("hex");
    expect(commitmentKeyOf(c)).toBe(expected);
    const r = await createCommitment(accepted, deps());
    if (!r.ok) throw new Error("must create");
    expect(r.artifact.commitmentId.value).toBe(expected);
  });

  it("artifactHash is KECCAK-256 over the canonical artifact incl. signature", async () => {
    const r = await createCommitment(await dogfoodAccepted(), deps());
    if (!r.ok) throw new Error("must create");
    const a = r.artifact;
    expect(a.artifactHash.algorithm).toBe("KECCAK-256");
    // independent recompute: hash = keccak256(JCS(artifact sans hash-field))
    const { artifactHash: _drop, ...sealed } = a;
    expect(a.artifactHash.value).toBe(
      keccak256(toBytes(canonicalJson(sealed))),
    );
    expect(a.artifactHash.value).toBe(artifactHashOf(sealed));
  });

  it("determinism: same candidate+signer in a fresh store → identical artifact", async () => {
    const accepted = await dogfoodAccepted();
    const r1 = await createCommitment(accepted, deps());
    const r2 = await createCommitment(accepted, deps()); // fresh store
    if (!r1.ok || !r2.ok) throw new Error("must create");
    expect(r2.artifact).toEqual(r1.artifact);
    expect(r2.artifact.artifactHash.value).toBe(r1.artifact.artifactHash.value);
    expect(r2.created).toBe(true); // fresh store — a real write both times
  });

  it("dedup (D-237-Q5): second create over the same store → stored artifact, no new write", async () => {
    const accepted = await dogfoodAccepted();
    const store = createMemoryCommitmentStore();
    const r1 = await createCommitment(accepted, { signer, store });
    const r2 = await createCommitment(accepted, { signer, store });
    if (!r1.ok || !r2.ok) throw new Error("must create");
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);
    expect(store.list()).toHaveLength(1);
  });

  it("REJECTED result → ok:false, nothing stored", async () => {
    const accepted = await dogfoodAccepted();
    const c = accepted.candidate;
    const rejected = await verifyCandidate(
      // outside the domain transition table → REJECTED
      { ...c, fromState: "supply-chain.offered" },
      {
        events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
        resolver,
        policies: {
          get: async () => ({
            definition: POLICY_DEF,
            policyHash: POLICY_DEF_HASH,
          }),
        },
        chainId: CHAIN,
      },
    );
    expect(rejected.verdict).toBe("REJECTED");
    const store = createMemoryCommitmentStore();
    const r = await createCommitment(rejected, { signer, store });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("VERDICT_REJECTED");
    expect(r.reasons?.length).toBeGreaterThan(0);
    expect(store.list()).toHaveLength(0);
  });

  it("signature verifies offline; tampered field or wrong chain → recovered ≠ signer", async () => {
    const r = await createCommitment(await dogfoodAccepted(), deps());
    if (!r.ok) throw new Error("must create");
    expect(
      verifyCommitmentSignature(r.artifact, signer.address, CHAIN),
    ).toBe(true);
    const tampered: StateTransitionCommitment = {
      ...r.artifact,
      toState: "supply-chain.returned",
    };
    expect(
      verifyCommitmentSignature(tampered, signer.address, CHAIN),
    ).toBe(false);
    expect(
      verifyCommitmentSignature(r.artifact, signer.address, CHAIN + 1),
    ).toBe(false);
    expect(r.artifact.signature.scheme).toBe("eip712");
    expect(r.artifact.signature.value).toMatch(/^0x[0-9a-fA-F]{130}$/);
  });

  it("immutability at the store: idempotent put never rewrites (json backend)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "commit-store-"));
    const store = createJsonCommitmentStore(join(dir, "commitments.json"));
    const accepted = await dogfoodAccepted();
    const r = await createCommitment(accepted, { signer, store });
    if (!r.ok) throw new Error("must create");
    // a hostile rewrite attempt keyed to the same id is a no-op
    const hostile = {
      ...r.artifact,
      verificationResult: "ACCEPTED",
      verifierVersion: "9.9.9",
    } as typeof r.artifact;
    store.put({ artifact: hostile, storedAt: new Date().toISOString() });
    const got = store.get(r.artifact.commitmentId.value);
    expect(got?.artifact.verifierVersion).toBe("0.1.0");
    expect(got?.artifact).toEqual(r.artifact);
    expect(store.list()).toHaveLength(1);
    // reloaded from disk — persistence is real, not a memory map
    const reloaded = createJsonCommitmentStore(join(dir, "commitments.json"));
    expect(reloaded.get(r.artifact.commitmentId.value)?.artifact).toEqual(
      r.artifact,
    );
  });
});
