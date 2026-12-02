/**
 * SLICE-240-4 integration: uploaded document bytes → content-digest evidence ref
 * → handoff evidence[] write payload → real 236-3 projection → 237 candidate/
 * verification/commitment evidenceRoot. No external URI is fetched; the server
 * artifact URL is a reference only.
 */
import { describe, expect, it } from "vitest";
import { InMemoryArtifactStore } from "@agentbadge/database";

import { ingestDocument } from "../../src/server/lib/process/document/ingest";
import { documentToEconEvidenceRef } from "../../src/server/lib/process/document/evidence";
import {
  buildCandidate,
  type CandidateEvidenceRef,
} from "../../src/server/lib/process/commitment/candidate";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import { evidenceRootOf } from "../../src/server/lib/process/commitment/artifact";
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
  documentArtifactForKeccak,
  documentBytes,
  documentUploadBody,
} from "./document-test-utils";

describe("document evidence → handoff/projection/commitment rail", () => {
  it("document content digest enters handoff evidence, projects SUPPORTED, verifies, and reaches evidenceRoot", async () => {
    const artifacts = new InMemoryArtifactStore();
    const bytes = documentBytes("evidence-integration");
    const artifact = documentArtifactForKeccak(bytes);
    const uploaded = await ingestDocument(documentUploadBody(artifact, bytes), { artifacts });
    expect(uploaded.ok).toBe(true);
    if (!uploaded.ok) return;
    expect(uploaded.artifactDigest).not.toBe(uploaded.contentDigest);
    expect((await artifacts.getArtifact(uploaded.artifactDigest))?.bytes).toEqual(bytes);

    const econ = documentToEconEvidenceRef(artifact, uploaded.artifactUri);
    expect(econ.supported).toBe(true);
    if (!econ.supported) return;
    expect(econ.evidence.hash).toBe(uploaded.contentDigest);
    expect(econ.evidence.uri).toBe(uploaded.artifactUri);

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
    const handoffWithDocument = {
      ...handoff,
      payload: { ...handoff.payload, evidence: evidenceRefs },
    };

    const handoffP = await registry.project(handoffWithDocument);
    expect(handoffP.mapping.status).toBe("SUPPORTED");
    expect(handoffP.mapping.issues).toEqual([]);
    const projectedEvidence = handoffP.interpretation.domainData?.evidence as
      | CandidateEvidenceRef[]
      | undefined;
    expect(projectedEvidence?.some((e) => e.hash === uploaded.contentDigest)).toBe(true);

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
        (e) => e.type === "document" && e.hash === uploaded.contentDigest,
      ),
    ).toBe(true);

    const localEvents = new Map(eventById);
    localEvents.set(handoff.idempotencyKey, handoffWithDocument);
    let evidenceByteFetches = 0;
    const accepted = await verifyCandidate(built.candidate, {
      events: { get: async (ref) => localEvents.get(ref.id) ?? null },
      verdicts: { project: (ev) => registry.project(ev) },
      resolver,
      policies: {
        get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
      },
      evidenceBytes: {
        get: async (ref) => {
          evidenceByteFetches += 1;
          return ref.type === "document" && ref.hash.toLowerCase() === uploaded.contentDigest
            ? bytes
            : null;
        },
      },
      chainId: CHAIN,
    });
    expect(accepted.verdict).toBe("ACCEPTED");
    expect(evidenceByteFetches).toBeGreaterThan(0);
    if (accepted.verdict !== "ACCEPTED") return;

    const created = await createCommitment(accepted, {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.artifact.evidenceRoot).toEqual(evidenceRootOf(built.candidate));
    expect(built.candidate.evidenceRefs.map((e) => e.hash)).toContain(uploaded.contentDigest);
    expect(built.candidate.evidenceRefs.map((e) => e.hash)).not.toContain(uploaded.artifactDigest);
    expect(created.artifact.evidenceRoot.domainSeparator).toBe("agentbadge.evidence-root");
  });
});
