/** SLICE-246-2 red: PolicyEvalCtx assembler with explicit provider seams. */
import { describe, expect, it, vi } from "vitest";

import {
  PolicyEvalCtxSchema,
  buildEvalCtx,
  type Delegation,
} from "../../src/server/lib/policy-engine";
import { POLICY_ACTOR, POLICY_COMMAND, POLICY_REF_A, baseEvalCtx } from "./helpers";

const delegation: Delegation = {
  delegationId: "del-1",
  delegator: POLICY_ACTOR,
  delegate: POLICY_ACTOR,
  scope: { action: "CompleteStep" },
  mayRedelegate: false,
  createdAt: "2026-11-30T11:00:00.000Z",
};

describe("buildEvalCtx", () => {
  it("assembles all preload slots through injected deps", async () => {
    const resolve = vi.fn(() => [{ delegation, chainDepth: 0 }]);
    const spend = vi.fn(() => ({ kind: "allow" }) as const);
    const consent = vi.fn(() => ({ kind: "ALLOW", reasonCode: "consent_ok" }) as const);
    const escrow = vi.fn(() => ({ status: "funded" }));
    const ctx = await buildEvalCtx(
      POLICY_COMMAND,
      { status: "READY", facts: {} },
      {
        delegation: { resolve },
        spendCheck: { check: spend },
        consent: { check: consent },
        escrow: { read: escrow },
      },
      { policyRefs: [POLICY_REF_A] },
    );
    expect(PolicyEvalCtxSchema.safeParse(ctx).success).toBe(true);
    expect(ctx.actor).toEqual(POLICY_COMMAND.actorRef);
    expect(ctx.command).toEqual(POLICY_COMMAND);
    expect(ctx.stepId).toBe(POLICY_COMMAND.stepId);
    expect(ctx.resolvedDelegations).toHaveLength(1);
    expect(ctx.spendCheck).toEqual({ kind: "allow" });
    expect(ctx.consentResult.reasonCode).toBe("consent_ok");
    expect(ctx.escrowState).toEqual({ status: "funded" });
    expect(ctx.policyRefs).toEqual([POLICY_REF_A]);
    expect(resolve).toHaveBeenCalledWith(POLICY_ACTOR, {
      processInstanceId: POLICY_COMMAND.processInstanceId,
      action: POLICY_COMMAND.kind,
      stepId: POLICY_COMMAND.stepId,
    });
  });

  it("uses explicit placeholders when optional providers are absent", async () => {
    const ctx = await buildEvalCtx(POLICY_COMMAND, null, {});
    expect(ctx).toEqual(baseEvalCtx({ stepState: null }));
    expect(ctx.resolvedDelegations).toEqual([]);
    expect(ctx.spendCheck).toBeNull();
    expect(ctx.consentResult).toEqual({
      kind: "ALLOW",
      reasonCode: "consent_stub",
      message: "consent placeholder until EPIC-249",
    });
  });

  it("reads escrow state from stepState.facts.escrow when no escrow provider exists", async () => {
    const escrow = { status: "funded", amountUsd: "1.00" };
    const ctx = await buildEvalCtx(POLICY_COMMAND, { status: "READY", facts: { escrow } }, {});
    expect(ctx.escrowState).toEqual(escrow);
  });

  it("fails loudly for malformed escrow snapshots instead of silently dropping them", async () => {
    await expect(
      buildEvalCtx(POLICY_COMMAND, { status: "READY", facts: { escrow: "funded" } }, {}),
    ).rejects.toThrow(/escrow/i);
  });
});
