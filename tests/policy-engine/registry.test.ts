/** SLICE-246-2 red: versioned immutable policy code-registry. */
import { beforeEach, describe, expect, it } from "vitest";

import {
  POLICY_REGISTRY_REJECT,
  getPolicy,
  listPolicies,
  registerPolicy,
  resetPolicies,
  type PolicyDefinition,
} from "../../src/server/lib/policy-engine";
import { baseEvalCtx } from "./helpers";

const evalAllow: PolicyDefinition["evaluate"] = () => ({
  kind: "ALLOW",
  reasons: [{ code: "ok", message: "ok" }],
  obligations: [],
});

function def(
  policyId = "test-policy",
  version = "1.0.0",
  evaluate: PolicyDefinition["evaluate"] = evalAllow,
): PolicyDefinition {
  return {
    policyId,
    version,
    declares: {},
    evaluate,
  };
}

describe("policy registry", () => {
  beforeEach(() => resetPolicies());

  it("registers a valid definition and returns an immutable version", () => {
    const input = def();
    const r = registerPolicy(input);
    expect(r.ok).toBe(true);
    const registered = getPolicy("test-policy", "1.0.0");
    expect(registered).toBeDefined();
    expect(Object.isFrozen(registered)).toBe(true);
    expect(Object.isFrozen(registered?.declares)).toBe(true);
    expect(registered?.evaluate(baseEvalCtx()).kind).toBe("ALLOW");
  });

  it("validates policyId, version, declares and evaluate shape", () => {
    for (const bad of [
      { ...def(), policyId: "Bad_Id" },
      { ...def(), version: "1" },
      { ...def(), evaluate: undefined },
      { ...def(), declares: { delegations: "yes" } },
      { ...def(), unknown: true },
    ]) {
      const r = registerPolicy(bad);
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.rejection.code).toBe(POLICY_REGISTRY_REJECT.INVALID_SCHEMA);
    }
  });

  it("identical re-registration is idempotent", () => {
    const input = def();
    expect(registerPolicy(input).ok).toBe(true);
    const again = registerPolicy(input);
    expect(again.ok).toBe(true);
    expect(listPolicies()).toHaveLength(1);
  });

  it("rejects the same id+version with different content", () => {
    expect(registerPolicy(def()).ok).toBe(true);
    const changed = registerPolicy(
      def("test-policy", "1.0.0", () => ({
        kind: "DENY",
        reasons: [{ code: "changed", message: "changed" }],
      })),
    );
    expect(changed.ok).toBe(false);
    if (changed.ok) throw new Error("unreachable");
    expect(changed.rejection.code).toBe(POLICY_REGISTRY_REJECT.VERSION_CONFLICT);
  });

  it("keeps independent versions side by side", () => {
    expect(registerPolicy(def("test-policy", "1.0.0")).ok).toBe(true);
    expect(registerPolicy(def("test-policy", "1.0.1")).ok).toBe(true);
    expect(getPolicy("test-policy", "1.0.0")).toBeDefined();
    expect(getPolicy("test-policy", "1.0.1")).toBeDefined();
  });

  it("lists registered versions in deterministic order", () => {
    registerPolicy(def("z-policy", "1.0.0"));
    registerPolicy(def("a-policy", "1.0.1"));
    registerPolicy(def("a-policy", "1.0.0"));
    expect(listPolicies().map((p) => `${p.policyId}@${p.version}`)).toEqual([
      "a-policy@1.0.0",
      "a-policy@1.0.1",
      "z-policy@1.0.0",
    ]);
  });
});
