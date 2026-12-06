/**
 * SLICE-240-3 integration: accepted measurement artifact → typed evidence ref
 * → would-be handoff evidence[] write payload → real 236-3 projection → 237
 * candidate/verification/commitment evidenceRoot. No ledger write and no
 * on-chain write are performed here; this is the fixture harness path.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryArtifactStore,
  InMemoryAssetStore,
  InMemoryMeasurementIngestStore,
} from "@agentbadge/database";

import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import {
  measurementEvidenceRootOf,
  measurementToEvidenceRef,
  toEconEvidenceRef,
} from "../../src/server/lib/process/measurement/evidence";
import {
  buildCandidate,
  type CandidateEvidenceRef,
} from "../../src/server/lib/process/commitment/candidate";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import {
  events,
  eventById,
  POLICY,
  POLICY_DEF,
  POLICY_DEF_HASH,
  refOf,
  registry,
  resolver,
  TEST_KEY,
  CHAIN,
} from "./hardening-fixtures";
import {
  measurementFixture,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
} from "./measurement-test-utils";

describe("measurement evidence → handoff/projection/commitment rail", () => {
  it("temperature observation enters handoff evidence, projects SUPPORTED, verifies, and reaches evidenceRoot", async () => {
    const fixture = measurementFixture("evidence-integration");
    const observation = await signMeasurement(
      unsignedMeasurement(fixture, 1),
      fixture.account,
    );
    // Run the real 240-1 ingest first: the evidence layer receives a digest
    // only after the signed observation has been accepted and its immutable
    // artifact persisted. No measurement bytes enter the evidence refs below.
    const tenant = "tenant-measurement-evidence-integration";
    const artifacts = new InMemoryArtifactStore();
    const measurementIngests = new InMemoryMeasurementIngestStore();
    const assets = new InMemoryAssetStore();
    await registerMeasurementAsset(assets, fixture, tenant);
    const acceptedObservation = await ingestMeasurement(
      observation,
      { httpWallet: fixture.account.address.toLowerCase() },
      {
        artifacts,
        measurementIngests,
        assets,
        registry: [fixture.registryRecord],
        tenant,
        now: () => new Date("2026-12-02T14:30:01.120Z"),
      },
    );
    expect(acceptedObservation.ok).toBe(true);
    if (!acceptedObservation.ok) return;
    const artifactHash = acceptedObservation.artifactDigest;
    const artifactUri = `https://agentbadge.xyz/api/v1/artifacts/${artifactHash}`;
    expect((await artifacts.getArtifact(artifactHash))?.canonicalJson).not.toContain(
      "receivedAt",
    );

    const canonical = measurementToEvidenceRef(observation, artifactHash, artifactUri);
    expect(canonical.issuer).toEqual(observation.deviceRef);
    const econ = toEconEvidenceRef(
      observation,
      artifactHash,
      artifactUri,
      fixture.registryRecord,
      { label: "reefer temperature sensor" },
    );
    expect(econ.supported).toBe(true);
    if (!econ.supported) return;

    const handoff = events.find(
      (e) => e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
    );
    const verify = events.find(
      (e) => e.source === "supply_chain" && e.kind === "verify" && e.seq === 6,
    );
    expect(handoff?.idempotencyKey).toBeDefined();
    expect(verify).toBeDefined();
    if (!handoff?.idempotencyKey || !verify) return;

    const priorEvidence = (handoff.payload?.evidence ?? []) as CandidateEvidenceRef[];
    const evidenceRefs = [...priorEvidence, econ.evidence];
    const handoffWithMeasurement = {
      ...handoff,
      payload: { ...handoff.payload, evidence: evidenceRefs },
    };

    // 236-3 real adapter+resolver rail: evidence rides domainData verbatim.
    const handoffP = await registry.project(handoffWithMeasurement);
    expect(handoffP.mapping.status).toBe("SUPPORTED");
    expect(handoffP.mapping.issues).toEqual([]);
    const projectedEvidence = handoffP.interpretation.domainData?.evidence as
      | CandidateEvidenceRef[]
      | undefined;
    expect(projectedEvidence?.some((e) => e.hash === artifactHash)).toBe(true);

    const verifyP = await registry.project({
      ...verify,
      payload: { ...verify.payload, policyRef: POLICY },
    });
    expect(verifyP.mapping.status).toBe("SUPPORTED");

    const built = buildCandidate(verifyP, {
      hopEventRefs: [refOf(handoffP)],
      evidenceRefs,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(
      built.candidate.evidenceRefs.some(
        (e) => e.type === "temperature" && e.hash === artifactHash,
      ),
    ).toBe(true);

    // Verification must see the same evidence in the attested causation event.
    // Use a local fixture map overlay; the immutable real dogfood events are not mutated.
    const localEvents = new Map(eventById);
    localEvents.set(handoff.idempotencyKey, handoffWithMeasurement);
    const accepted = await verifyCandidate(built.candidate, {
      events: { get: async (ref) => localEvents.get(ref.id) ?? null },
      verdicts: { project: (ev) => registry.project(ev) },
      resolver,
      policies: {
        get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
      },
      chainId: CHAIN,
    });
    expect(accepted.verdict).toBe("ACCEPTED");
    if (accepted.verdict !== "ACCEPTED") return;

    const created = await createCommitment(accepted, {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const expectedRoot = measurementEvidenceRootOf(built.candidate.evidenceRefs);
    expect(created.artifact.evidenceRoot).toEqual(expectedRoot);
    expect(built.candidate.evidenceRefs.map((e) => e.hash)).toContain(artifactHash);
    expect(created.artifact.evidenceRoot.domainSeparator).toBe("agentbadge.evidence-root");
  });
});
