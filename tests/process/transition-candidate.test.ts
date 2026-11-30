/**
 * SLICE-237-1: TransitionCandidate + buildCandidate — custody candidate
 * from a verify ProcessEventProjection (D-235-28, D-237-Q2/Q5).
 *
 * Happy path runs the REAL rail: the dogfood fixture events
 * (tests/process/fixtures/dogfood/events.json — actual emitted events)
 * projected by the production supply-chain adapter through the real
 * 236-2 ActorResolver. The only synthetic input: `policyRef` on the
 * verify payload — the real dogfood verdicts ship WITHOUT it (landmine:
 * zero prod candidates today), and a policyRef-carrying verdict is what
 * the 237-8 registered-actor run will emit. Everything else — the event,
 * the projection, the potential — is genuine.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import {
  buildCandidate,
  CANDIDATE_REJECTION,
  TransitionCandidateSchema,
  type CandidateRejection,
} from "../../src/server/lib/process/commitment/candidate";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";

const DIR = `${import.meta.dirname}/fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];

const registry = createAdapterRegistry([
  createSupplyChainAdapter({
    resolver: createActorResolver({
      actors: {
        getById: async (w) =>
          (new Map<string, ActorIdentityRow>(
            [ORG, AGENT, DEVICE].map((a) => [
              a,
              { type: "EXTERNAL_AGENT" },
            ]),
          )).get(w) ?? null,
      },
      erc8004: { get: async () => undefined, list: async () => [] },
      defaultChainId: CHAIN,
    }),
    chainId: CHAIN,
  }),
]);

/** The real hop-0 events, verbatim from the emitted dogfood stream. */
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

/** verify event + policyRef — the one field prod verdicts lack. */
const verifyWithPolicy = (over: Record<string, unknown> = {}) => ({
  ...verifyEvent,
  payload: { ...verifyEvent.payload, policyRef: POLICY, ...over },
});

describe("buildCandidate — dogfood custody candidate (SLICE-237-1)", () => {
  it("real dogfood verify+handoff → candidate with all fields", async () => {
    const handoffP = await registry.project(handoffEvent);
    const verifyP = await registry.project(verifyWithPolicy());
    const payP = await registry.project(payEvent);
    expect(verifyP.mapping.status).toBe("SUPPORTED");
    expect(verifyP.interpretation.domainData?.commitmentPotential).toBeDefined();

    const r = buildCandidate(verifyP, {
      hopEventRefs: [refOf(handoffP)],
      evidenceRefs: handoffEvent.payload?.evidence,
      relatedSettlementRefs: [refOf(payP)],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c = r.candidate;

    // schema self-check — the emitted candidate IS contract-shaped
    expect(() => TransitionCandidateSchema.parse(c)).not.toThrow();

    // subject = the shipped batch (physical.batch, custody subject)
    expect(c.subjectAssetRef.assetType).toBe("physical.batch");
    expect(c.subjectAssetRef.domain).toBe("supply-chain");
    expect(c.subjectAssetRef.externalReferences[0]).toEqual({
      namespace: "agentbadge:supply-chain",
      referenceType: "shipment",
      value: "dogfood-fish-114",
    });

    // adapter custody constants, verbatim from the potential (AC2)
    expect(c.fromState).toBe("supply-chain.paid");
    expect(c.toState).toBe("supply-chain.verified");
    expect(c.policyRef).toBe(POLICY);

    // causation = hop handoff + the accepting verdict (last); the
    // escrow pay event is related, NEVER a cause (D-235-28).
    expect(c.causationEventRefs).toEqual([
      { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:4" },
      { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:6" },
    ]);
    expect(c.relatedSettlementRefs).toEqual([
      { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:5" },
    ]);
    expect(
      c.causationEventRefs.some(
        (r) => r.id === "ev:supply_chain:dogfood-fish-114:5",
      ),
    ).toBe(false);

    // hop evidence rides verbatim (gps/temperature/signature triple)
    expect(c.evidenceRefs).toHaveLength(3);
    expect(c.evidenceRefs?.map((e) => e.type)).toEqual([
      "gps",
      "temperature",
      "signature",
    ]);

    expect(c.proposedByAdapter).toEqual({
      name: "supply-chain",
      version: "0.3.0",
    });
  });

  it("no policyRef → no candidate (POLICY_REF_MISSING, logged)", async () => {
    // the REAL verify event — pass verdict, no policyRef (the prod shape)
    const verifyP = await registry.project(verifyEvent);
    const onReject = vi.fn<(r: CandidateRejection) => void>();
    const r = buildCandidate(
      verifyP,
      { hopEventRefs: [refOf(verifyP)] },
      { onReject },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(CANDIDATE_REJECTION.POLICY_REF_MISSING);
    expect(onReject).toHaveBeenCalledWith(r.rejection);
  });

  it("fail verdict → VERDICT_NOT_ACCEPTED", async () => {
    const verifyP = await registry.project(
      verifyWithPolicy({ outcome: "fail" }),
    );
    const r = buildCandidate(verifyP, { hopEventRefs: [refOf(verifyP)] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(CANDIDATE_REJECTION.VERDICT_NOT_ACCEPTED);
  });

  it("potential on PARTIAL but no subject → SUBJECT_MISSING", async () => {
    // pass+policyRef without shipmentId/deliverableHash: the adapter
    // emits potential (outcome∧policyRef only) but subjectRefs is empty.
    const bare = verifyWithPolicy();
    delete (bare.payload as Record<string, unknown>).shipmentId;
    const verifyP = await registry.project(bare);
    expect(verifyP.mapping.status).toBe("PARTIAL");
    expect(
      verifyP.interpretation.domainData?.commitmentPotential,
    ).toBeDefined();
    const r = buildCandidate(verifyP, { hopEventRefs: [refOf(verifyP)] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(CANDIDATE_REJECTION.SUBJECT_MISSING);
  });

  it("PARTIAL (unresolved actor) WITH subject still builds — status gate is the trigger's call", async () => {
    const verifyP = await registry.project({
      ...verifyWithPolicy(),
      actor: `0x${"ff".repeat(20)}`, // unregistered → ACTOR_UNRESOLVED
    });
    expect(verifyP.mapping.status).toBe("PARTIAL");
    const handoffP = await registry.project(handoffEvent);
    const r = buildCandidate(verifyP, { hopEventRefs: [refOf(handoffP)] });
    // the builder lifts data; semantic rejection is 237-2's job
    expect(r.ok).toBe(true);
  });

  it("empty hopEventRefs → CAUSATION_INVALID", async () => {
    const verifyP = await registry.project(verifyWithPolicy());
    const r = buildCandidate(verifyP, { hopEventRefs: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(CANDIDATE_REJECTION.CAUSATION_INVALID);
  });

  it("verdict ref riding hopEventRefs is stripped → re-appended trailing", async () => {
    const handoffP = await registry.project(handoffEvent);
    const verifyP = await registry.project(verifyWithPolicy());
    const r = buildCandidate(verifyP, {
      // N-14/N-22: the verdict ref can't strand mid-list — it is
      // stripped from hops and re-appended in the trailing slot.
      hopEventRefs: [refOf(verifyP), refOf(handoffP)],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candidate.causationEventRefs).toHaveLength(2);
    expect(r.candidate.causationEventRefs[1]?.id).toBe(
      "ev:supply_chain:dogfood-fish-114:6",
    );
  });

  it("determinism: same inputs → identical candidate (dedup-key stability, D-237-Q5)", async () => {
    const handoffP = await registry.project(handoffEvent);
    const verifyP = await registry.project(verifyWithPolicy());
    const ctx = { hopEventRefs: [refOf(handoffP)] };
    const [r1, r2] = [buildCandidate(verifyP, ctx), buildCandidate(verifyP, ctx)];
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect(JSON.stringify(r2.candidate)).toBe(JSON.stringify(r1.candidate));
  });
});
