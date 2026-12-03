/**
 * SLICE-241-3 evidence generator. Runs the deterministic software conformance
 * suite against the synthetic portable fixture only. No network, chain RPC,
 * production evidence, or secret key material; the harness uses the repo's
 * public repeated-byte test signer solely to produce a deterministic fixture
 * artifact signature.
 *
 * Re-run from hackathon/server:
 *   bun docs/EPIC-241/evidence/generate-software-conformance-report.mts
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runSoftwareConformance } from "../../../src/server/lib/process/software/conformance.ts";
import {
  conformanceDeps,
  loadSoftwareConformanceFixture,
} from "../../../tests/process/software/conformance-fixture.ts";

const evidenceDir = dirname(fileURLToPath(import.meta.url));
const report = await runSoftwareConformance(
  loadSoftwareConformanceFixture(),
  conformanceDeps(),
);

if (report.overall !== "PASS") {
  throw new Error(`software conformance did not pass: ${report.overall}`);
}
if (!report.commitmentArtifact || !report.localAnchor || !report.releaseCommitment) {
  throw new Error("software conformance missing commitment or local anchor evidence");
}

const artifact = report.commitmentArtifact;
const anchorEvidence = {
  schemaVersion: "epic-241-software-local-anchor/1",
  synthetic: true,
  syntheticMarker: report.syntheticMarker,
  localAnchor: report.localAnchor,
  verification: {
    commitmentIdMatchesArtifact:
      report.localAnchor.commitmentId === artifact.commitmentId.value,
    artifactHashMatchesArtifact:
      report.localAnchor.artifactHash === artifact.artifactHash.value,
    anchorType: "local",
    chainRpcUsed: false,
    networkUsed: false,
    blockNumberZeroMeansMockSend: true,
  },
};

writeFileSync(
  join(evidenceDir, "software-conformance-commitment.json"),
  `${JSON.stringify(artifact, null, 2)}\n`,
);
writeFileSync(
  join(evidenceDir, "software-conformance-anchor.json"),
  `${JSON.stringify(anchorEvidence, null, 2)}\n`,
);
writeFileSync(
  join(evidenceDir, "software-conformance-report.json"),
  `${JSON.stringify(report)}\n`,
);

console.log(JSON.stringify({
  overall: report.overall,
  criteria: report.criteria.map((c) => `${c.id}:${c.status}`),
  commitmentId: report.releaseCommitment.commitmentId,
  artifactHash: report.releaseCommitment.artifactHash,
  evidenceRoot: report.releaseCommitment.evidenceRoot,
}, null, 2));
