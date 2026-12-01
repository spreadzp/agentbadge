/**
 * SLICE-246-1: policy-engine skeleton — frozen D-246 decision/ctx
 * contracts, standalone default-allow port, env bypass, module purity.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadPolicyEngine } from "../../src/config/env/policy-engine";
import type { ExecutionCommand as RuntimeExecutionCommand } from "../../src/server/lib/process-runtime/commands";
import {
  POLICY_ERROR,
  PolicyDecisionSchema,
  PolicyEvalCtxSchema,
  createPolicyPort,
  type ActorRef,
  type ExecutionCommand,
  type PolicyEvalCtx,
} from "../../src/server/lib/policy-engine";

const ACTOR: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    {
      namespace: "eip155:5042002",
      referenceType: "wallet",
      value: `0x${"ab".repeat(20)}`,
    },
  ],
};

const COMMAND: ExecutionCommand = {
  commandId: "0f1e2d3c-4b5a-6978-90ab-cdef01234567",
  processInstanceId: "proc-01JTEST",
  stepId: "handoff-hop-0",
  kind: "CompleteStep",
  payload: { shipmentId: "shp_1" },
  actorRef: ACTOR,
  issuedAt: "2026-11-30T12:00:00.000Z",
};

const REASON = {
  code: "no_policies",
  message: "no policies are registered for this step",
  policyId: "system",
  policyVersion: "1.0.0",
} as const;

const OBLIGATION = {
  code: "attach_evidence",
  params: { type: "receipt" },
} as const;

function evalCtx(): PolicyEvalCtx {
  return {
    actor: ACTOR,
    command: COMMAND,
    stepId: COMMAND.stepId,
    stepState: { status: "READY", facts: { attempt: 1 } },
    resolvedDelegations: [
      {
        delegation: {
          delegationId: "del-1",
          delegator: ACTOR,
          delegate: ACTOR,
          scope: {
            processInstanceId: COMMAND.processInstanceId,
            domain: "supply-chain",
            action: COMMAND.kind,
            stepId: COMMAND.stepId,
          },
          mayRedelegate: false,
          createdAt: "2026-11-30T11:00:00.000Z",
        },
        chainDepth: 0,
      },
    ],
    spendCheck: { kind: "deny", cap: "10.00", reason: "cap_exceeded" },
    consentResult: { kind: "ALLOW", reasonCode: "consent_stub" },
    escrowState: { status: "funded", asset: "USDC", amountUsd: "1.00" },
  };
}

describe("PolicyDecision contract (D-246)", () => {
  it("accepts ALLOW with reasons and obligations", () => {
    const r = PolicyDecisionSchema.safeParse({
      kind: "ALLOW",
      reasons: [REASON],
      obligations: [OBLIGATION],
    });
    expect(r.success).toBe(true);
  });

  it("accepts DENY with reasons and no obligations field", () => {
    const r = PolicyDecisionSchema.safeParse({
      kind: "DENY",
      reasons: [{ ...REASON, code: "policy_denied" }],
    });
    expect(r.success).toBe(true);
  });

  it("accepts REQUIRE_APPROVAL with an ActorRef approver", () => {
    const r = PolicyDecisionSchema.safeParse({
      kind: "REQUIRE_APPROVAL",
      reasons: [{ ...REASON, code: "owner_approval_required" }],
      approver: ACTOR,
    });
    expect(r.success).toBe(true);
  });

  it("rejects malformed decisions and unknown kinds", () => {
    expect(PolicyDecisionSchema.safeParse({ kind: "MAYBE", reasons: [] }).success).toBe(false);
    expect(PolicyDecisionSchema.safeParse({ kind: "ALLOW", reasons: [] }).success).toBe(false);
  });
});

describe("PolicyEvalCtx preload contract (D-246-Q10)", () => {
  it("carries actor/command/step/delegation/spend/consent/escrow snapshots", () => {
    const r = PolicyEvalCtxSchema.safeParse(evalCtx());
    expect(r.success).toBe(true);
  });

  it("uses explicit null for absent preload slots rather than hidden IO", () => {
    const ctx = {
      ...evalCtx(),
      stepState: null,
      spendCheck: null,
      escrowState: null,
      resolvedDelegations: [],
    };
    expect(PolicyEvalCtxSchema.safeParse(ctx).success).toBe(true);
  });
});

describe("245 structural compatibility (test-only, no module dependency)", () => {
  it("a runtime ExecutionCommand is assignable to the policy snapshot", async () => {
    const runtimeCommand: RuntimeExecutionCommand = {
      commandId: COMMAND.commandId,
      processInstanceId: COMMAND.processInstanceId,
      stepId: COMMAND.stepId,
      kind: "CompleteStep",
      payload: COMMAND.payload,
      actorRef: ACTOR,
      issuedAt: COMMAND.issuedAt,
    };
    const decision = await createPolicyPort({ enabled: true }).check(runtimeCommand, evalCtx());
    expect(decision.kind).toBe("ALLOW");
  });
});

describe("standalone PolicyPort skeleton", () => {
  it("disabled engine bypasses with ALLOW policy_engine_disabled", async () => {
    const port = createPolicyPort({ enabled: false });
    const decision = await port.check(COMMAND, evalCtx());
    expect(decision.kind).toBe("ALLOW");
    if (decision.kind !== "ALLOW") throw new Error("unreachable");
    expect(decision.reasons[0]?.code).toBe("policy_engine_disabled");
    expect(decision.obligations).toEqual([]);
  });

  it("enabled empty-registry skeleton returns ALLOW no_policies", async () => {
    const port = createPolicyPort({ enabled: true });
    const decision = await port.check(COMMAND, evalCtx());
    expect(decision.kind).toBe("ALLOW");
    if (decision.kind !== "ALLOW") throw new Error("unreachable");
    expect(decision.reasons[0]?.code).toBe("no_policies");
  });

  it("default construction is disabled — fail-open only as an explicit bypass", async () => {
    const decision = await createPolicyPort().check(COMMAND, evalCtx());
    expect(decision.kind).toBe("ALLOW");
    if (decision.kind !== "ALLOW") throw new Error("unreachable");
    expect(decision.reasons[0]?.code).toBe("policy_engine_disabled");
  });
});

describe("POLICY_ENGINE_ENABLED env section", () => {
  const original = process.env.POLICY_ENGINE_ENABLED;

  afterEach(() => {
    if (original === undefined) delete process.env.POLICY_ENGINE_ENABLED;
    else process.env.POLICY_ENGINE_ENABLED = original;
  });

  it("absent or false → undefined full bypass", () => {
    delete process.env.POLICY_ENGINE_ENABLED;
    expect(loadPolicyEngine()).toBeUndefined();
    process.env.POLICY_ENGINE_ENABLED = "false";
    expect(loadPolicyEngine()).toBeUndefined();
  });

  it("true → enabled config section", () => {
    process.env.POLICY_ENGINE_ENABLED = "true";
    expect(loadPolicyEngine()).toEqual({ enabled: true });
  });
});

describe("typed error codes", () => {
  it("exposes stable machine codes for fail-closed later slices", () => {
    expect(POLICY_ERROR.POLICY_NOT_FOUND).toBe("policy_not_found");
    expect(POLICY_ERROR.POLICY_EVAL_ERROR).toBe("policy_eval_error");
    expect(POLICY_ERROR.DELEGATION_CHAIN_BROKEN).toBe("delegation_chain_broken");
    expect(POLICY_ERROR.PROVIDER_MISSING).toBe("provider_missing");
  });
});

// ─── module purity: no hono / prisma / chain imports ─────────────

const MODULE_DIR = `${import.meta.dirname}/../../src/server/lib/policy-engine`;
const BANNED = [
  "hono",
  "prisma",
  "@prisma",
  "@agentbadge/database",
  "@agentbadge/hedera-",
  "@agentbadge/evm-",
  "@hashgraph/",
  "viem",
  "ethers",
];

const moduleFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) out.push(p);
    }
  };
  walk(MODULE_DIR);
  return out;
};

describe("policy-engine purity (contract)", () => {
  it("module files import no hono/prisma/chain code", () => {
    const offenders: string[] = [];
    for (const file of moduleFiles()) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)) {
        const spec = m[1];
        if (BANNED.some((b) => spec === b || spec.startsWith(`${b}/`)))
          offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
