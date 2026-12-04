/**
 * SLICE-241-3: software conformance run — the eight R3-9 criteria as
 * separate machine-checkable steps. Fixture data is synthetic only; no
 * network, ledger, chain RPC, or production evidence.
 */
import { describe, expect, it } from "vitest";

import { runSoftwareConformance } from "../../../src/server/lib/process/software/conformance";
import {
  conformanceDeps,
  loadSoftwareConformanceFixture,
} from "./conformance-fixture";

type Report = Awaited<ReturnType<typeof runSoftwareConformance>>;
const criterion = (report: Report, id: string) =>
  report.criteria.find((c) => c.id === id);

describe("software conformance run (SLICE-241-3)", () => {
  it("returns a deterministic machine-readable report with all eight R3-9 criteria green", async () => {
    const report = await runSoftwareConformance(loadSoftwareConformanceFixture(), conformanceDeps());

    expect(report.schemaVersion).toBe("software-conformance-report/1");
    expect(report.synthetic).toBe(true);
    expect(report.overall).toBe("PASS");
    expect(report.criteria.map((c) => c.id)).toEqual([
      "workflow-definition-valid",
      "process-step-contract",
      "universal-refs-no-supply-chain",
      "adapter-required-inputs",
      "required-events-supported",
      "invalid-inputs-no-acceptance",
      "release-commitment-reproducible",
      "reference-vectors-match",
    ]);
    for (const c of report.criteria) {
      expect(c.status, `${c.id}: ${JSON.stringify(c.evidence)}`).toBe("PASS");
      expect(c.evidence).toBeDefined();
    }

    expect(criterion(report, "workflow-definition-valid")?.evidence).toMatchObject({
      workflowId: "software-development-conformance",
      validator: "process-contracts/v1 WorkflowDefinitionSchema + validateWorkflow",
      issueCount: 0,
    });
    expect(criterion(report, "process-step-contract")?.evidence).toMatchObject({
      stepCount: 4,
      stepTypes: ["software.commit", "software.ci", "software.review", "software.release"],
    });
    const vectorEvidence = criterion(report, "reference-vectors-match")?.evidence as {
      checked: number;
      failureCount: number;
    };
    expect(vectorEvidence.failureCount).toBe(0);
    expect(vectorEvidence.checked).toBeGreaterThan(20);

    expect(report.releaseCommitment).toMatchObject({
      fromState: "software.review-approved",
      toState: "software.released",
      verificationResult: "ACCEPTED",
      transitionPolicyRef: "software.release-gate/1",
    });
    expect(report.releaseCommitment?.commitmentId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(report.releaseCommitment?.artifactHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(report.releaseCommitment?.evidenceRoot).toMatch(/^0x[0-9a-f]{64}$/);
    expect(report.releaseCommitment?.policyHash).toBe(report.releaseCommitment?.expectedPolicyHash);
    expect(report.localAnchor).toMatchObject({
      anchorType: "local",
      commitmentId: report.releaseCommitment?.commitmentId,
      artifactHash: report.releaseCommitment?.artifactHash,
      status: "anchored",
      reference: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      mode: "mock-send-no-chain",
    });
  });

  it("rebuilds the release commitment from the same inputs/evidence byte-stably", async () => {
    const first = await runSoftwareConformance(loadSoftwareConformanceFixture(), conformanceDeps());
    const second = await runSoftwareConformance(loadSoftwareConformanceFixture(), conformanceDeps());

    expect(second.releaseCommitment).toEqual(first.releaseCommitment);
    expect(second.localAnchor).toEqual(first.localAnchor);
    expect(second).toEqual(first);
  });

  it("fail branches never mint an ACCEPTED software release commitment", async () => {
    const report = await runSoftwareConformance(loadSoftwareConformanceFixture(), conformanceDeps());
    const evidence = criterion(report, "invalid-inputs-no-acceptance")?.evidence as {
      ciFail: { accepted: boolean; reasons: string[] };
      reviewReject: { accepted: boolean; reasons: string[] };
    };

    expect(evidence.ciFail.accepted).toBe(false);
    expect(evidence.reviewReject.accepted).toBe(false);
    expect(evidence.ciFail.reasons.join(" ")).toMatch(/ci/i);
    expect(evidence.reviewReject.reasons.join(" ")).toMatch(/review/i);
  });

  it("strict digest checking turns tampered evidence bytes into a failed conformance run", async () => {
    const tampered = loadSoftwareConformanceFixture();
    const ci = Uint8Array.from(tampered.artifactContents.ci);
    ci[ci.length - 2] = 0x20;
    tampered.artifactContents = { ...tampered.artifactContents, ci };

    const report = await runSoftwareConformance(tampered, conformanceDeps());
    expect(report.overall).toBe("FAIL");
    expect(criterion(report, "adapter-required-inputs")?.status).toBe("FAIL");
    expect(criterion(report, "release-commitment-reproducible")?.status).toBe("FAIL");
    expect(report.releaseCommitment).toBeUndefined();
  });
});
