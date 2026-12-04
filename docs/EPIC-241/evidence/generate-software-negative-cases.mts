/**
 * SLICE-241-4 negative-case evidence generator. Synthetic portable fixture
 * only; deterministic, network-free, and no production evidence/secrets.
 *
 * Re-run from hackathon/server:
 *   bun docs/EPIC-241/evidence/generate-software-negative-cases.mts
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateSoftwareNegativeCases } from "../../../src/server/lib/process/software/conformance-negative.ts";
import {
  conformanceDeps,
  loadSoftwareConformanceFixture,
} from "../../../tests/process/software/conformance-fixture.ts";

const evidenceDir = dirname(fileURLToPath(import.meta.url));
const fixture = loadSoftwareConformanceFixture();
const workflow = fixture.workflow as { workflowId: string; version: string };
const cases = await evaluateSoftwareNegativeCases(fixture, conformanceDeps(), {
  workflowId: workflow.workflowId,
  version: workflow.version,
});

const required = [
  "ci-fail",
  "review-reject",
  "release-evidence-mismatch",
  "unknown-committer",
];
if (cases.map((c) => c.id).join(",") !== required.join(",")) {
  throw new Error("negative-case set drifted from SLICE-241-4 required cases");
}
if (cases.some((c) => c.accepted || c.candidateCreated)) {
  throw new Error("negative case unexpectedly accepted or created a candidate");
}

const evidence = {
  schemaVersion: "software-negative-cases/1",
  synthetic: true,
  syntheticMarker: "fixture:software:* conformance data only — no production adoption claim",
  networkUsed: false,
  chainRpcUsed: false,
  cases,
};
writeFileSync(
  join(evidenceDir, "software-negative-cases.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
);
console.log(JSON.stringify(cases.map((c) => ({ id: c.id, codes: c.codes })), null, 2));
