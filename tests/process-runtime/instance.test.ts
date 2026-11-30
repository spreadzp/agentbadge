import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import {
  getProcess,
  journalInstancePort,
  PROCESS_INIT_KIND,
  PROCESS_INIT_STEP_ID,
  startProcess,
} from "../../src/server/lib/process-runtime/instance.js";
import { dispatch } from "../../src/server/lib/process-runtime/dispatch.js";
import {
  getDefinition,
  registerDefinition,
  resetDefinitions,
} from "../../src/server/lib/process-runtime/workflows/registry.js";
import type {
  ActorRef,
  ExecutionCommand,
  ExecutorPort,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";

const AGENT: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "a" },
  ],
};

const WF: RuntimeWorkflowDefinition = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
    { stepId: "b", stepType: "test.step", dependsOn: ["a"], policyRefs: [] },
  ],
};

const executor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true, // pure test double (R2 M-6)
  execute: async () => ({ status: "DONE", result: { ok: 1 } }),
};

function mkCmd(pid: string, stepId: string): ExecutionCommand {
  return {
    commandId: randomUUID(),
    processInstanceId: pid,
    stepId,
    kind: "CompleteStep",
    payload: {},
    actorRef: AGENT,
    issuedAt: new Date().toISOString(),
  };
}

beforeEach(() => resetDefinitions());

function mkDeps() {
  const journal = new InMemoryJournalStore();
  registerDefinition(WF);
  return {
    journal,
    resolveWorkflow: getDefinition,
    // R3 H-5: the seams are required — tests exercise them with
    // open-posture stubs (no auth boundary in unit tests).
    authorizeStart: () => ({ ok: true as const }),
    resolveStartVersion: () => undefined,
    dispatchDeps: {
      journal,
      instances: journalInstancePort(journal, getDefinition),
      resolveWorkflow: getDefinition,
      resolveExecutor: () => executor,
      allowUnconstrainedActor: true, // 245-9 C-1 opt-out: no auth here
      authenticateActor: (raw: unknown) => (raw as ExecutionCommand).actorRef,
    },
  };
}

describe("startProcess / getProcess (245-4)", () => {
  it("creates the instance: init row DONE, status ACTIVE, roots executable", async () => {
    const d = mkDeps();
    const r = await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT },
      d,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.replayed).toBe(false);
    expect(r.instance.status).toBe("ACTIVE");
    expect(r.instance.currentSteps).toEqual(["a"]);
    const row = await d.journal.getByCommandId(`init:${r.instance.id}`);
    expect(row?.kind).toBe(PROCESS_INIT_KIND);
    expect(row?.stepId).toBe(PROCESS_INIT_STEP_ID);
    expect(row?.status).toBe("DONE");
  });

  it("unknown workflow → WORKFLOW_NOT_FOUND", async () => {
    const d = mkDeps();
    const r = await startProcess(
      { workflowId: "ghost", version: "9.9.9", initiator: AGENT },
      d,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rejection.code).toBe("WORKFLOW_NOT_FOUND");
  });

  it("repeated start with the same id → replayed, single init row", async () => {
    const d = mkDeps();
    const pid = "proc:test-idem";
    const a = await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT, processInstanceId: pid },
      d,
    );
    const b = await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT, processInstanceId: pid },
      d,
    );
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(b.replayed).toBe(true);
      expect(b.instance.id).toBe(a.instance.id);
    }
    const rows = await d.journal.listByInstance(pid);
    expect(rows.filter((r) => r.kind === PROCESS_INIT_KIND)).toHaveLength(1);
  });

  it("getProcess on unknown id → null", async () => {
    const d = mkDeps();
    expect(await getProcess("proc:ghost", d)).toBeNull();
  });

  it("e2e: start → dispatch steps → instance advances → COMPLETED", async () => {
    const d = mkDeps();
    const started = await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT, context: { ref: "x" } },
      d,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const pid = started.instance.id;

    // step b before dep → DENIED (R5 H-3: pre-insert — the denied
    // attempt lands NO journal row; a flood can't bloat history).
    const early = await dispatch(mkCmd(pid, "b"), d.dispatchDeps);
    expect(early.status).toBe("DENIED");
    expect(early.reasonCode).toBe("DEPS_UNSATISFIED");
    expect(await d.journal.getByCommandId(early.commandId)).toBeNull();

    expect((await dispatch(mkCmd(pid, "a"), d.dispatchDeps)).status).toBe(
      "DONE",
    );
    const mid = await getProcess(pid, d);
    expect(mid?.instance.currentSteps).toEqual(["b"]);
    expect(mid?.instance.status).toBe("ACTIVE");

    expect((await dispatch(mkCmd(pid, "b"), d.dispatchDeps)).status).toBe(
      "DONE",
    );
    const done = await getProcess(pid, d);
    expect(done?.instance.status).toBe("COMPLETED");
    expect(done?.instance.currentSteps).toEqual([]);
    // history = init + the two executed commands — the early DENIED
    // attempt never journalled (R5 H-3: pre-insert refusals leave no
    // CANCELLED rows to flood the window).
    expect(
      done?.history.filter((e) => e.kind === PROCESS_INIT_KIND),
    ).toHaveLength(1);
    expect(done?.history.some((e) => e.status === "CANCELLED")).toBe(
      false,
    );
  });

  it("failed attempt with nothing pending → instance FAILED", async () => {
    const d = mkDeps();
    const pid = "proc:fail";
    await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT, processInstanceId: pid },
      d,
    );
    await d.journal.insert({
      commandId: "c1",
      processInstanceId: pid,
      stepId: "a",
      kind: "CompleteStep",
      payload: {},
    });
    await d.journal.claim("c1", { owner: "x", untilMs: 1 });
    await d.journal.complete("c1", { status: "FAILED", lastError: "boom" }, { owner: "x", untilMs: 1 });
    const view = await getProcess(pid, d);
    expect(view?.instance.status).toBe("FAILED");
  });

  it("definition missing on read → definitionMissing flag, honest status", async () => {
    const d = mkDeps();
    const pid = "proc:missing-def";
    await startProcess(
      { workflowId: "test-wf", version: "1.0.0", initiator: AGENT, processInstanceId: pid },
      d,
    );
    resetDefinitions();
    const view = await getProcess(pid, d);
    expect(view?.definitionMissing).toBe(true);
    expect(view?.instance.currentSteps).toEqual([]);
    expect(view?.instance.status).toBe("ACTIVE");
  });
});
