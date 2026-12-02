/** SLICE-246-2 red: PolicyEngine resolution, fail-closed eval, audit stamping. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  PolicyEngine,
  createPolicyPort,
  registerPolicy,
  resetPolicies,
  type PartialDecision,
  type PolicyDefinition,
} from "../../src/server/lib/policy-engine";
import { POLICY_COMMAND, POLICY_REF_A, POLICY_REF_B, baseEvalCtx } from "./helpers";

const partialAllow = (code = "policy_allow"): PartialDecision => ({
  kind: "ALLOW",
  reasons: [{ code, message: `message ${code}` }],
  obligations: [],
});

const partialDeny = (code = "policy_deny"): PartialDecision => ({
  kind: "DENY",
  reasons: [{ code, message: `message ${code}` }],
});

function registerTestPolicy(
  policyId: string,
  evaluate: PolicyDefinition["evaluate"],
  declares: PolicyDefinition["declares"] = {},
): void {
  const r = registerPolicy({ policyId, version: "1.0.0", declares, evaluate });
  if (!r.ok) throw new Error(r.rejection.message);
}

describe("PolicyEngine", () => {
  beforeEach(() => resetPolicies());

  it("empty policyRefs produce explicit ALLOW no_policies", async () => {
    const out = await new PolicyEngine().check(POLICY_COMMAND, baseEvalCtx());
    expect(out.kind).toBe("ALLOW");
    if (out.kind !== "ALLOW") throw new Error("unreachable");
    expect(out.reasons[0]).toMatchObject({
      code: "no_policies",
      policyId: "policy-engine",
    });
  });

  it("resolves refs, evaluates all policies and composes independent of order", async () => {
    const evalA = vi.fn(() => partialAllow("allow_a"));
    const evalB = vi.fn(() => partialDeny("deny_b"));
    registerTestPolicy("policy-a", evalA);
    registerTestPolicy("policy-b", evalB);
    const engine = new PolicyEngine();
    const forward = await engine.check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A, POLICY_REF_B] }),
    );
    const reverse = await engine.check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_B, POLICY_REF_A] }),
    );
    expect(evalA).toHaveBeenCalledTimes(2);
    expect(evalB).toHaveBeenCalledTimes(2);
    expect(reverse).toEqual(forward);
    expect(forward.kind).toBe("DENY");
    expect(forward.reasons.map((r) => r.code)).toEqual(["allow_a", "deny_b"]);
  });

  it("stamps policyId/version into every policy-authored reason", async () => {
    registerTestPolicy("policy-a", () => partialAllow("stamped"));
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.reasons[0]).toMatchObject({
      code: "stamped",
      policyId: "policy-a",
      policyVersion: "1.0.0",
    });
  });

  it("missing registration is fail-closed policy_not_found but other policies still evaluate", async () => {
    const evalA = vi.fn(() => partialAllow());
    registerTestPolicy("policy-a", evalA);
    const missing = { ...POLICY_REF_B, policyId: "missing-policy" };
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [missing, POLICY_REF_A] }),
    );
    expect(evalA).toHaveBeenCalledOnce();
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_not_found")).toBe(true);
  });

  it("a ref without policyId is fail-closed policy_not_found", async () => {
    const ref = { ...POLICY_REF_A };
    delete ref.policyId;
    const out = await new PolicyEngine().check(POLICY_COMMAND, baseEvalCtx({ policyRefs: [ref] }));
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_not_found")).toBe(true);
  });

  it("throwing evaluate is fail-closed policy_eval_error", async () => {
    registerTestPolicy("policy-a", () => {
      throw new Error("boom");
    });
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_eval_error")).toBe(true);
  });

  it("async/thenable evaluate output violates sync purity and fails closed", async () => {
    registerTestPolicy("policy-a", (() =>
      Promise.resolve(partialAllow())) as unknown as PolicyDefinition["evaluate"]);
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_eval_error")).toBe(true);
  });

  it("rejected thenables are still contained as policy_eval_error", async () => {
    registerTestPolicy("policy-a", (() =>
      Promise.reject(new Error("late failure"))) as unknown as PolicyDefinition["evaluate"]);
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_eval_error")).toBe(true);
  });

  it("invalid decision shape is fail-closed policy_eval_error", async () => {
    registerTestPolicy("policy-a", (() => ({
      kind: "ALLOW",
      reasons: [],
    })) as unknown as PolicyDefinition["evaluate"]);
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "policy_eval_error")).toBe(true);
  });

  it("declared spend without a configured provider is fail-closed provider_missing", async () => {
    registerTestPolicy("policy-a", () => partialAllow(), { spend: true });
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A] }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "provider_missing")).toBe(true);
  });

  it("configured providers satisfy declared preload requirements", async () => {
    registerTestPolicy("policy-a", () => partialAllow(), { spend: true });
    const engine = new PolicyEngine({
      spendCheck: { check: () => ({ kind: "allow" }) },
    });
    const out = await engine.check(
      POLICY_COMMAND,
      baseEvalCtx({
        policyRefs: [POLICY_REF_A],
        spendCheck: { kind: "allow" },
      }),
    );
    expect(out.kind).toBe("ALLOW");
  });

  it("consent stub and absent escrow are valid 246-2 placeholders, not missing providers", async () => {
    registerTestPolicy("policy-a", () => partialAllow(), { consent: true, escrow: true });
    const out = await new PolicyEngine().check(
      POLICY_COMMAND,
      baseEvalCtx({ policyRefs: [POLICY_REF_A], escrowState: null }),
    );
    expect(out.kind).toBe("ALLOW");
    expect(out.reasons.some((r) => r.code === "provider_missing")).toBe(false);
  });

  it("malformed ctx fails closed instead of reaching policies", async () => {
    const evalA = vi.fn(() => partialAllow());
    registerTestPolicy("policy-a", evalA);
    const badCtx = { ...baseEvalCtx({ policyRefs: [POLICY_REF_A] }), actor: null };
    const out = await new PolicyEngine().check(POLICY_COMMAND, badCtx as never);
    expect(evalA).not.toHaveBeenCalled();
    expect(out.kind).toBe("DENY");
    expect(out.reasons[0]?.code).toBe("policy_eval_error");
  });

  it("createPolicyPort(enabled) wires the real engine while preserving empty-ref ALLOW", async () => {
    const out = await createPolicyPort({ enabled: true }).check(POLICY_COMMAND, baseEvalCtx());
    expect(out.kind).toBe("ALLOW");
    if (out.kind !== "ALLOW") throw new Error("unreachable");
    expect(out.reasons[0]?.code).toBe("no_policies");
  });
});
