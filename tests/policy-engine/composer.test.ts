/** SLICE-246-2 red: deterministic worst-severity decision composer. */
import { describe, expect, it } from "vitest";

import { composePolicyDecisions, type PolicyDecision } from "../../src/server/lib/policy-engine";
import { OWNER_ACTOR, POLICY_ACTOR, allowDecision, denyDecision, reason } from "./helpers";

const approval = (
  approver = OWNER_ACTOR,
  code = "approval_required",
  policyId = "approval-policy",
): Extract<PolicyDecision, { kind: "REQUIRE_APPROVAL" }> => ({
  kind: "REQUIRE_APPROVAL",
  reasons: [reason(code, policyId)],
  approver,
});

describe("composePolicyDecisions", () => {
  it("DENY wins over REQUIRE_APPROVAL and ALLOW", () => {
    const out = composePolicyDecisions([
      allowDecision("allow_a", "policy-a"),
      approval(),
      denyDecision("deny_b", "policy-b"),
    ]);
    expect(out.kind).toBe("DENY");
    expect(out.reasons.map((r) => r.code)).toEqual(["allow_a", "approval_required", "deny_b"]);
  });

  it("REQUIRE_APPROVAL wins over ALLOW", () => {
    const out = composePolicyDecisions([allowDecision(), approval()]);
    expect(out.kind).toBe("REQUIRE_APPROVAL");
  });

  it("empty input is explicit ALLOW no_policies", () => {
    const out = composePolicyDecisions([]);
    expect(out.kind).toBe("ALLOW");
    if (out.kind !== "ALLOW") throw new Error("unreachable");
    expect(out.reasons[0]?.code).toBe("no_policies");
    expect(out.obligations).toEqual([]);
  });

  it("deduplicates reasons by code with deterministic output", () => {
    const a: PolicyDecision = {
      kind: "ALLOW",
      reasons: [reason("shared", "policy-z"), reason("a_only", "policy-a")],
      obligations: [],
    };
    const b: PolicyDecision = {
      kind: "DENY",
      reasons: [reason("shared", "policy-a"), reason("b_only", "policy-b")],
    };
    const forward = composePolicyDecisions([a, b]);
    const reverse = composePolicyDecisions([b, a]);
    expect(reverse).toEqual(forward);
    expect(forward.kind).toBe("DENY");
    expect(forward.reasons.map((r) => r.code)).toEqual(["a_only", "b_only", "shared"]);
    expect(forward.reasons.filter((r) => r.code === "shared")).toHaveLength(1);
  });

  it("deduplicates obligations by code independent of input order", () => {
    const x: PolicyDecision = {
      kind: "ALLOW",
      reasons: [reason("x", "policy-x")],
      obligations: [
        { code: "attach_evidence", params: { type: "receipt" } },
        { code: "z_obligation", params: {} },
      ],
    };
    const y: PolicyDecision = {
      kind: "ALLOW",
      reasons: [reason("y", "policy-y")],
      obligations: [{ code: "attach_evidence", params: { type: "receipt" } }],
    };
    const forward = composePolicyDecisions([x, y]);
    const reverse = composePolicyDecisions([y, x]);
    expect(reverse).toEqual(forward);
    if (forward.kind !== "ALLOW") throw new Error("unreachable");
    expect(forward.obligations.map((o) => o.code)).toEqual(["attach_evidence", "z_obligation"]);
  });

  it("chooses one approver deterministically when approvals disagree", () => {
    const first = approval(POLICY_ACTOR, "need_agent", "policy-a");
    const second = approval(OWNER_ACTOR, "need_owner", "policy-z");
    const forward = composePolicyDecisions([first, second]);
    const reverse = composePolicyDecisions([second, first]);
    expect(reverse).toEqual(forward);
    expect(forward.kind).toBe("REQUIRE_APPROVAL");
  });
});
