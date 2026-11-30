/**
 * SLICE-245-1: process-runtime kernel — local types 1:1 by schema-axis
 * process/1 (D-245-Q1), ExecutionCommand validation, kernel-purity
 * contract test, and the toWorkflowDefinition() seam.
 *
 * The server does NOT link @agentbadge/process-contracts (D-235-12):
 * mirror schemas in lib/process-runtime are in lockstep with
 * packages/process-contracts/src/v1 and get conformance-checked
 * package-side when 235 ships — exactly like lib/process/commitment.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  EXECUTION_COMMAND_KINDS,
  SYSTEM_COMMAND_KINDS,
  parseExecutionCommand,
  systemCommandId,
  COMMAND_REJECTION,
} from "../../src/server/lib/process-runtime/commands";
import {
  RUNTIME_WORKFLOW_DEFINITION_SCHEMA_ID,
  RuntimeWorkflowDefinitionSchema,
  toWorkflowDefinition,
} from "../../src/server/lib/process-runtime/types";
import { validateRuntimeWorkflow } from "../../src/server/lib/process-runtime/workflow-validation";
import type { ProcessInstance } from "../../src/server/lib/process-runtime/instance";
import type {
  ExecutorContext,
  ExecutorPort,
  ExecutionOutcome,
} from "../../src/server/lib/process-runtime/ports";

// ─── kernel purity: no hono / prisma / chain imports ─────────────

const KERNEL_DIR = `${import.meta.dirname}/../../src/server/lib/process-runtime`;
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
/** adapters/ is allowed to import domain code — the kernel files are not. */
const SKIP_DIRS = new Set(["adapters"]);

const kernelFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) out.push(p);
    }
  };
  walk(KERNEL_DIR);
  return out;
};

describe("kernel purity (contract)", () => {
  it("kernel files import no hono/prisma/chain code", () => {
    const offenders: string[] = [];
    for (const file of kernelFiles()) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(
        /(?:from|import)\s+["']([^"']+)["']/g,
      )) {
        const spec = m[1];
        if (BANNED.some((b) => spec === b || spec.startsWith(`${b}/`)))
          offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

// ─── ExecutionCommand validation ─────────────────────────────────

const ACTOR = {
  type: "AI_AGENT",
  externalReferences: [
    {
      namespace: "eip155:5042002",
      referenceType: "wallet",
      value: `0x${"ab".repeat(20)}`,
    },
  ],
};

const baseCommand = {
  commandId: "0f1e2d3c-4b5a-6978-90ab-cdef01234567",
  processInstanceId: "proc-01JTEST",
  stepId: "handoff-hop-0",
  kind: "CompleteStep",
  payload: { shipmentId: "shp_1", hopIndex: 0 },
  actorRef: ACTOR,
  issuedAt: "2026-11-30T12:00:00.000Z",
};

describe("parseExecutionCommand", () => {
  it("accepts a valid domain command", () => {
    const r = parseExecutionCommand(baseCommand);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.command.kind).toBe("CompleteStep");
    expect(r.command.commandId).toBe(baseCommand.commandId);
    expect(r.command.payload).toEqual(baseCommand.payload);
  });

  it("defaults payload to {} when omitted", () => {
    const { payload: _p, ...noPayload } = baseCommand;
    const r = parseExecutionCommand(noPayload);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.command.payload).toEqual({});
  });

  it("rejects an unknown kind with a bounded error", () => {
    const r = parseExecutionCommand({ ...baseCommand, kind: "FlyToMoon" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(COMMAND_REJECTION.UNKNOWN_KIND);
    expect(r.rejection.message.length).toBeLessThanOrEqual(200);
  });

  it("rejects a malformed shape (non-uuid commandId)", () => {
    const r = parseExecutionCommand({
      ...baseCommand,
      commandId: "not-a-uuid",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(COMMAND_REJECTION.INVALID_SCHEMA);
  });

  it("accepts a system command with deterministic sys: id", () => {
    const commandId = systemCommandId(
      "WakeStep",
      baseCommand.processInstanceId,
      "wait-1",
      2,
    );
    expect(commandId).toBe(
      `sys:WakeStep:${baseCommand.processInstanceId}:wait-1:2`,
    );
    const r = parseExecutionCommand({
      ...baseCommand,
      commandId,
      kind: "WakeStep",
      stepId: "wait-1",
    });
    expect(r.ok).toBe(true);
  });

  it("rejects a forged sys: id pointing at another instance/step (245-9 C-1)", () => {
    const forged = systemCommandId("WakeStep", "other-proc", "wait-9", 1);
    const r = parseExecutionCommand({
      ...baseCommand,
      commandId: forged,
      kind: "WakeStep",
      stepId: "wait-1",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(COMMAND_REJECTION.SYS_ID_MISMATCH);
  });

  it("rejects a system kind without a sys: commandId", () => {
    const r = parseExecutionCommand({ ...baseCommand, kind: "WakeStep" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe(COMMAND_REJECTION.SYS_ID_MISMATCH);
  });

  it("kind set is closed and partitioned domain/system", () => {
    for (const k of SYSTEM_COMMAND_KINDS)
      expect(EXECUTION_COMMAND_KINDS).toContain(k);
    expect(EXECUTION_COMMAND_KINDS).toContain("CompleteStep");
    expect(EXECUTION_COMMAND_KINDS).toContain("AcceptHandoff");
    expect(EXECUTION_COMMAND_KINDS).toContain("SubmitEvidence");
  });
});

// ─── WorkflowDefinition mirror + seam ────────────────────────────

const validDef = {
  workflowId: "supply-chain-hop",
  version: "1.0.0",
  domain: "supply-chain",
  steps: [
    {
      stepId: "offer",
      stepType: "supply-chain.offer",
      dependsOn: [],
      policyRefs: [],
    },
    {
      stepId: "handoff",
      stepType: "supply-chain.handoff",
      dependsOn: ["offer"],
      policyRefs: [],
    },
  ],
};

describe("toWorkflowDefinition seam", () => {
  it("round-trips a local definition through the process/1 shape", () => {
    const local = RuntimeWorkflowDefinitionSchema.parse(validDef);
    const r = toWorkflowDefinition(local);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.definition.schema).toBe(RUNTIME_WORKFLOW_DEFINITION_SCHEMA_ID);
    expect(r.definition).toEqual({ schema: "workflow-definition/1", ...validDef });
  });

  it("rejects an invalid definition with a bounded error", () => {
    const bad = { ...validDef, workflowId: "UPPER_CASE" };
    const local = { ...bad, steps: bad.steps } as never;
    const r = toWorkflowDefinition(local);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.rejection.code).toBe("WORKFLOW_INVALID_SCHEMA");
  });
});

describe("validateRuntimeWorkflow (DAG rules, mirror of 235-6)", () => {
  it("reports duplicate stepIds", () => {
    const def = RuntimeWorkflowDefinitionSchema.parse({
      ...validDef,
      steps: [...validDef.steps, { ...validDef.steps[0] }],
    });
    const issues = validateRuntimeWorkflow(def);
    expect(issues.some((i) => i.code === "WORKFLOW_DUPLICATE_STEP_ID")).toBe(
      true,
    );
  });

  it("reports dangling dependsOn", () => {
    const def = RuntimeWorkflowDefinitionSchema.parse({
      ...validDef,
      steps: [
        { ...validDef.steps[1], dependsOn: ["ghost-step"] },
      ],
    });
    const issues = validateRuntimeWorkflow(def);
    expect(
      issues.some((i) => i.code === "WORKFLOW_DANGLING_DEPENDENCY"),
    ).toBe(true);
  });

  it("reports cycles", () => {
    const def = RuntimeWorkflowDefinitionSchema.parse({
      ...validDef,
      steps: [
        { ...validDef.steps[0], dependsOn: ["handoff"] },
        validDef.steps[1],
      ],
    });
    const issues = validateRuntimeWorkflow(def);
    expect(issues.some((i) => i.code === "WORKFLOW_CYCLE")).toBe(true);
  });
});

// ─── compile-level shape checks ──────────────────────────────────

describe("kernel shapes", () => {
  it("ProcessInstance carries id/workflowRef/currentSteps/status", () => {
    const inst: ProcessInstance = {
      id: "proc-01",
      workflowId: "supply-chain-hop",
      version: "1.0.0",
      currentSteps: ["offer"],
      status: "ACTIVE",
    };
    expect(inst.status).toBe("ACTIVE");
  });

  it("ExecutorPort outcome union covers deferred", async () => {
    const exec: ExecutorPort = {
      stepTypes: ["supply-chain.handoff"],
      execute: async (): Promise<ExecutionOutcome> => ({
        status: "DEFERRED",
        scheduledAt: "2026-11-30T13:00:00.000Z",
      }),
    };
    const ctx: ExecutorContext = { now: () => 0, deps: {} };
    const parsed = parseExecutionCommand(baseCommand);
    if (!parsed.ok) throw new Error("fixture command must parse");
    const out = await exec.execute(parsed.command, ctx);
    expect(out.status).toBe("DEFERRED");
  });
});
