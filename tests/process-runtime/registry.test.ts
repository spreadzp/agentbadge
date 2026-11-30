import { beforeEach, describe, expect, it } from "vitest";

import {
  getDefinition,
  listDefinitions,
  registerDefinition,
  REGISTRY_REJECT,
  resetDefinitions,
} from "../../src/server/lib/process-runtime/workflows/registry.js";

const DEF = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.a", dependsOn: [], policyRefs: [] },
    { stepId: "b", stepType: "test.b", dependsOn: ["a"], policyRefs: [] },
  ],
};

beforeEach(() => resetDefinitions());

describe("workflow registry (245-4)", () => {
  it("registers a valid definition; getDefinition resolves (id,version)", () => {
    const r = registerDefinition(DEF);
    expect(r.ok).toBe(true);
    const got = getDefinition("test-wf", "1.0.0");
    expect(got?.workflowId).toBe("test-wf");
    expect(got?.steps).toHaveLength(2);
    expect(getDefinition("test-wf", "2.0.0")).toBeUndefined();
  });

  it("JSON import is first-class — plain parsed object registers", () => {
    const fromJson = JSON.parse(JSON.stringify(DEF));
    expect(registerDefinition(fromJson).ok).toBe(true);
  });

  it("schema-invalid → WORKFLOW_INVALID_SCHEMA (bounded message)", () => {
    const r = registerDefinition({ workflowId: "X", steps: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.rejection.code).toBe(REGISTRY_REJECT.INVALID_SCHEMA);
      expect(r.rejection.message.length).toBeLessThanOrEqual(200);
    }
  });

  it("dup stepId → INVALID_DAG WORKFLOW_DUPLICATE_STEP_ID", () => {
    const r = registerDefinition({
      ...DEF,
      steps: [DEF.steps[0], DEF.steps[0]],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.rejection.code).toBe(REGISTRY_REJECT.INVALID_DAG);
      expect(r.rejection.issues?.[0]?.code).toBe(
        "WORKFLOW_DUPLICATE_STEP_ID",
      );
    }
  });

  it("dangling dep → INVALID_DAG WORKFLOW_DANGLING_DEPENDENCY", () => {
    const r = registerDefinition({
      ...DEF,
      steps: [{ ...DEF.steps[0], dependsOn: ["ghost"] }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.rejection.issues?.[0]?.code).toBe(
        "WORKFLOW_DANGLING_DEPENDENCY",
      );
      expect(r.rejection.message).toContain("ghost");
    }
  });

  it("cycle → INVALID_DAG WORKFLOW_CYCLE with the exact path", () => {
    const r = registerDefinition({
      ...DEF,
      steps: [
        { ...DEF.steps[0], dependsOn: ["b"] },
        DEF.steps[1],
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const cycle = r.rejection.issues?.find(
        (i) => i.code === "WORKFLOW_CYCLE",
      );
      expect(cycle?.message).toContain("a");
      expect(cycle?.message).toContain("b");
    }
  });

  it("immutability: identical re-register is idempotent, divergent → VERSION_CONFLICT", () => {
    expect(registerDefinition(DEF).ok).toBe(true);
    // identical (fresh object, same content)
    const again = registerDefinition(JSON.parse(JSON.stringify(DEF)));
    expect(again.ok).toBe(true);
    // different content, same id+version → reject
    const divergent = registerDefinition({
      ...DEF,
      steps: [DEF.steps[0]],
    });
    expect(divergent.ok).toBe(false);
    if (!divergent.ok) {
      expect(divergent.rejection.code).toBe(
        REGISTRY_REJECT.VERSION_CONFLICT,
      );
    }
    // a new version of the same workflowId registers fine
    const v2 = registerDefinition({ ...DEF, version: "2.0.0" });
    expect(v2.ok).toBe(true);
  });

  it("listDefinitions → versioned summaries", () => {
    registerDefinition(DEF);
    registerDefinition({ ...DEF, version: "2.0.0" });
    const list = listDefinitions();
    expect(list).toHaveLength(2);
    expect(list.map((d) => d.version).sort()).toEqual(["1.0.0", "2.0.0"]);
    expect(list[0]?.stepCount).toBe(2);
  });
});
