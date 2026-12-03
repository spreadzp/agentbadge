/**
 * SLICE-241-4: negative software cases — every failure must fail closed for
 * its own structured reason, never as a generic green-pass omission.
 */
import { describe, expect, it } from "vitest";

import { evaluateSoftwareNegativeCases } from "../../../src/server/lib/process/software/conformance-negative";
import type { SoftwareNegativeCaseId } from "../../../src/server/lib/process/software/conformance-negative";
import {
  conformanceDeps,
  loadSoftwareConformanceFixture,
} from "./conformance-fixture";

const runCases = async () => {
  const fixture = loadSoftwareConformanceFixture();
  const workflow = fixture.workflow as { workflowId: string; version: string };
  const cases = await evaluateSoftwareNegativeCases(fixture, conformanceDeps(), {
    workflowId: workflow.workflowId,
    version: workflow.version,
  });
  return { fixture, cases };
};
const byId = (
  cases: Awaited<ReturnType<typeof evaluateSoftwareNegativeCases>>,
  id: SoftwareNegativeCaseId,
) => {
  const found = cases.find((c) => c.id === id);
  expect(found).toBeDefined();
  return found!;
};

describe("software negative conformance cases (SLICE-241-4)", () => {
  it("covers exactly the four required negative cases with structured outputs", async () => {
    const { cases } = await runCases();
    expect(cases.map((c) => c.id)).toEqual([
      "ci-fail",
      "review-reject",
      "release-evidence-mismatch",
      "unknown-committer",
    ]);
    for (const c of cases) {
      expect(c.accepted).toBe(false);
      expect(c.candidateCreated).toBe(false);
      expect(c.codes.length).toBeGreaterThan(0);
      expect(c.reasons.length).toBe(c.codes.length);
    }
  });

  it("CI fail does not complete the ci step, blocks review/release dependencies, and rejects with NO_ACCEPTING_VERDICT", async () => {
    const { cases } = await runCases();
    const c = byId(cases, "ci-fail");
    expect(c.codes).toContain("NO_ACCEPTING_VERDICT");
    expect(c.reasons.join(" ")).toMatch(/ci status/i);
    expect(c.dependencyBlocked).toEqual(["review", "release"]);
  });

  it("review reject makes the release transition impossible with TRANSITION_NOT_ALLOWED", async () => {
    const { fixture, cases } = await runCases();
    const c = byId(cases, "review-reject");
    expect(c.codes).toContain("TRANSITION_NOT_ALLOWED");
    expect(c.reasons.join(" ")).toMatch(/review verdict/i);

    const workflow = fixture.workflow as {
      steps: { stepId: string; dependsOn: string[] }[];
    };
    expect(workflow.steps.find((step) => step.stepId === "review")?.dependsOn).toEqual(["ci"]);
    expect(workflow.steps.find((step) => step.stepId === "release")?.dependsOn).toEqual(["review"]);
  });

  it("forged release evidence bytes reject commitment verification with EVIDENCE_MISMATCH", async () => {
    const { cases } = await runCases();
    const c = byId(cases, "release-evidence-mismatch");
    expect(c.codes).toContain("EVIDENCE_MISMATCH");
    expect(c.reasons.join(" ")).toMatch(/release evidence digest/i);
  });

  it("unknown committer resolves PARTIAL and rejects the transition with ACTOR_UNRESOLVED", async () => {
    const { cases } = await runCases();
    const c = byId(cases, "unknown-committer");
    expect(c.projectionStatus).toBe("PARTIAL");
    expect(c.projectionIssueCodes).toEqual(["ACTOR_UNRESOLVED"]);
    expect(c.codes).toContain("ACTOR_UNRESOLVED");
  });
});
