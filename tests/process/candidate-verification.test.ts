/**
 * SLICE-237-2: verifyCandidate — central verification service
 * (D-235-28). The rail is the same real one as 237-1: dogfood fixture
 * events → production supply-chain adapter → real 236-2 resolver →
 * buildCandidate → verifyCandidate. Broken candidates are the real
 * one with ONE tampered field (parsed through TransitionCandidateSchema
 * to stay schema-valid) — every reason code gets its own broken
 * candidate (slice AC-1).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { keccak256, toBytes } from "viem";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import {
  buildCandidate,
  TransitionCandidateSchema,
  type TransitionCandidate,
} from "../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import {
  VERIFICATION_REJECTION,
  type PolicyBinding,
  type PolicyLookupPort,
  type VerificationRejection,
} from "../../src/server/lib/process/commitment/verification-types";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const STRANGER = `0x${"ff".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";

/** The registry's machine-readable definition — its digest is the
 *  policyHash the verdict binds. */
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
const verifyWithPolicy = (over: Record<string, unknown> = {}) => ({
  ...verifyEvent,
  payload: { ...verifyEvent.payload, policyRef: POLICY, ...over },
});

/** The REAL dogfood candidate — handoff + verify(+policyRef) + pay. */
async function dogfoodCandidate(): Promise<TransitionCandidate> {
  const handoffP = await registry.project(handoffEvent);
  const verifyP = await registry.project(verifyWithPolicy());
  const payP = await registry.project(payEvent);
  const r = buildCandidate(verifyP, {
    hopEventRefs: [refOf(handoffP)],
    evidenceRefs: handoffEvent.payload?.evidence,
    relatedSettlementRefs: [refOf(payP)],
  });
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error("fixture candidate must build");
  return r.candidate;
}

/** Tampered copy, still schema-valid. */
const tampered = (
  c: TransitionCandidate,
  over: Record<string, unknown>,
): TransitionCandidate => TransitionCandidateSchema.parse({ ...c, ...over });

const policies = (
  binding: PolicyBinding | null = {
    definition: POLICY_DEF,
    policyHash: POLICY_DEF_HASH,
  },
): PolicyLookupPort => ({ get: async () => binding });

/** Default deps — real ledger view over the fixture events. */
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
const codes = (reasons: VerificationRejection[]) => reasons.map((r) => r.code);

describe("verifyCandidate (SLICE-237-2)", () => {
  it("happy path: dogfood candidate → ACCEPTED + verified policyHash", async () => {
    const c = await dogfoodCandidate();
    const r = await verifyCandidate(c, makeDeps());
    expect(r.verdict).toBe("ACCEPTED");
    if (r.verdict !== "ACCEPTED") return;
    expect(r.policyHash).toEqual({
      canonicalization: "RFC8785",
      hashAlgorithm: "SHA-256",
      domainSeparator: "agentbadge.policy",
      value: POLICY_DEF_HASH,
    });
  });

  it("EVENT_REF_MISSING — causation ref not in the ledger", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, {
      causationEventRefs: [
        ...c.causationEventRefs,
        { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:99" },
      ],
    });
    const r = await verifyCandidate(broken, makeDeps());
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    // 237-10 F-1: a missing causation event also breaks the
    // accepting-verdict attestation (trailing-ref rule) — both codes.
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.EVENT_REF_MISSING,
      VERIFICATION_REJECTION.NO_ACCEPTING_VERDICT,
    ]);
  });

  it("ACTOR_UNRESOLVED — a causation event's actor is unregistered", async () => {
    const c = await dogfoodCandidate();
    // the handoff event with an unregistered actor, same ledger key
    const foreignHandoff = { ...handoffEvent, actor: STRANGER };
    const r = await verifyCandidate(
      c,
      makeDeps({
        events: {
          get: async (ref: { id: string }) =>
            ref.id === handoffEvent.idempotencyKey
              ? foreignHandoff
              : (eventById.get(ref.id) ?? null),
        },
      }),
    );
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toContain(VERIFICATION_REJECTION.ACTOR_UNRESOLVED);
    expect(
      r.reasons.find((x) => x.code === VERIFICATION_REJECTION.ACTOR_UNRESOLVED)
        ?.message,
    ).toContain(STRANGER);
  });

  it("ASSET_UNRESOLVED — no causation event attests the subject", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, {
      subjectAssetRef: {
        ...c.subjectAssetRef,
        externalReferences: [
          {
            namespace: "agentbadge:supply-chain",
            referenceType: "shipment",
            value: "shp-ghost-999",
          },
        ],
      },
    });
    const r = await verifyCandidate(broken, makeDeps());
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    // 237-10 F-1: subject unattested → the trailing verdict can't be
    // bound to the candidate's subject either — both codes.
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.ASSET_UNRESOLVED,
      VERIFICATION_REJECTION.NO_ACCEPTING_VERDICT,
    ]);
  });

  it("EVIDENCE_MISSING — declared evidence ref never attested", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, {
      evidenceRefs: [
        ...c.evidenceRefs,
        { type: "gps", hash: `0x${"de".repeat(32)}` },
      ],
    });
    const r = await verifyCandidate(broken, makeDeps());
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toEqual([VERIFICATION_REJECTION.EVIDENCE_MISSING]);
    expect(r.reasons[0]?.field).toBe("evidenceRefs[3]");
  });

  it("EVIDENCE_MISMATCH — fetched bytes digest ≠ declared hash", async () => {
    const c = await dogfoodCandidate();
    const r = await verifyCandidate(
      c,
      makeDeps({
        evidenceBytes: { get: async () => toBytes("tampered content") },
      }),
    );
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.EVIDENCE_MISMATCH,
      VERIFICATION_REJECTION.EVIDENCE_MISMATCH,
      VERIFICATION_REJECTION.EVIDENCE_MISMATCH,
    ]);
  });

  it("bytes port returning the true content → no mismatch", async () => {
    // an attested ref whose declared hash really IS keccak256(content)
    const content = toBytes("reefer log T-9, +4.1C");
    const honestRef = {
      type: "temperature",
      hash: keccak256(content),
      issuer: { address: DEVICE, type: "device" },
    };
    const honestHandoff = {
      ...handoffEvent,
      payload: { ...handoffEvent.payload, evidence: [honestRef] },
    };
    const handoffP = await registry.project(honestHandoff);
    const verifyP = await registry.project(verifyWithPolicy());
    const built = buildCandidate(verifyP, {
      hopEventRefs: [refOf(handoffP)],
      evidenceRefs: [honestRef],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const r = await verifyCandidate(
      built.candidate,
      makeDeps({
        events: {
          get: async (ref: { id: string }) =>
            ref.id === handoffEvent.idempotencyKey
              ? honestHandoff
              : (eventById.get(ref.id) ?? null),
        },
        evidenceBytes: { get: async () => content },
      }),
    );
    expect(r.verdict).toBe("ACCEPTED");
  });

  it("POLICY_HASH_MISMATCH — unknown policyRef", async () => {
    const c = await dogfoodCandidate();
    const r = await verifyCandidate(c, makeDeps({ policies: policies(null) }));
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
    ]);
  });

  it("POLICY_HASH_MISMATCH — declared hash ≠ recomputed definition", async () => {
    const c = await dogfoodCandidate();
    const stale = `0x${"ab".repeat(32)}`;
    const r = await verifyCandidate(
      c,
      makeDeps({
        policies: policies({ definition: POLICY_DEF, policyHash: stale }),
      }),
    );
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
    ]);
  });

  it("TRANSITION_NOT_ALLOWED — pair outside the domain table", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, { fromState: "supply-chain.offered" });
    const r = await verifyCandidate(broken, makeDeps());
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    // H-3: a tampered transition also fails the accepting-verdict
    // check — the ledger's verdict attests the REAL pair only.
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.TRANSITION_NOT_ALLOWED,
      VERIFICATION_REJECTION.NO_ACCEPTING_VERDICT,
    ]);
  });

  it("violations collect — missing ref + bad transition report both", async () => {
    const c = await dogfoodCandidate();
    const broken = tampered(c, {
      fromState: "supply-chain.offered",
      causationEventRefs: [
        { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:99" },
        ...c.causationEventRefs,
      ],
    });
    const r = await verifyCandidate(broken, makeDeps());
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict !== "REJECTED") return;
    expect(codes(r.reasons)).toEqual([
      VERIFICATION_REJECTION.EVENT_REF_MISSING,
      VERIFICATION_REJECTION.TRANSITION_NOT_ALLOWED,
      VERIFICATION_REJECTION.NO_ACCEPTING_VERDICT,
    ]);
  });

  it("pure service: two calls on the same candidate → identical result, ports only read", async () => {
    const c = await dogfoodCandidate();
    const get = vi.fn(async (ref: { id: string }) => eventById.get(ref.id) ?? null);
    const deps = makeDeps({ events: { get } });
    const [r1, r2] = [
      await verifyCandidate(c, deps),
      await verifyCandidate(c, deps),
    ];
    expect(r2).toEqual(r1);
    expect(r1.verdict).toBe("ACCEPTED");
  });
});
