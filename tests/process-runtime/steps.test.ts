import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ExecutorPort,
  ExecutionOutcome,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import { dispatch } from "../../src/server/lib/process-runtime/dispatch.js";
import { sweepOnce, type SweeperDeps } from "../../src/server/lib/process-runtime/sweeper.js";
import {
  getProcess,
  journalInstancePort,
  startProcess,
  type ProcessRuntimeDeps,
} from "../../src/server/lib/process-runtime/instance.js";
import {
  registerExecutor,
  resetExecutorsForTests,
  resolveExecutor,
} from "../../src/server/lib/process-runtime/executors.js";
import {
  waitExecutor,
  timeoutExecutor,
  notifyExecutor,
  gateExecutor,
} from "../../src/server/lib/process-runtime/steps/index.js"; // side-effect: registers system.*
import type { GatePort, NotifyPort } from "../../src/server/lib/process-runtime/ports.js";

const AGENT_A: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "a" },
  ],
};

let T = 1_000_000;

const WAIT_WF: RuntimeWorkflowDefinition = {
  workflowId: "test-wait",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "wait-1", stepType: "system.wait", dependsOn: [], policyRefs: [] },
    { stepId: "a", stepType: "test.step", dependsOn: ["wait-1"], policyRefs: [] },
  ],
};

const TIMEOUT_WF: RuntimeWorkflowDefinition = {
  workflowId: "test-timeout",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
    { stepId: "to-1", stepType: "system.timeout", dependsOn: ["a"], policyRefs: [] },
    { stepId: "escalate", stepType: "test.step", dependsOn: ["to-1"], policyRefs: [] },
  ],
};

const TERMINAL_TIMEOUT_WF: RuntimeWorkflowDefinition = {
  workflowId: "test-timeout-terminal",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
    { stepId: "to-1", stepType: "system.timeout", dependsOn: ["a"], policyRefs: [] },
  ],
};

function mkCmd(over: Partial<ExecutionCommand> = {}): ExecutionCommand {
  return {
    commandId: randomUUID(),
    processInstanceId: "proc-1",
    stepId: "a",
    kind: "CompleteStep",
    payload: {},
    actorRef: AGENT_A,
    issuedAt: new Date(T).toISOString(),
    ...over,
  };
}

const okExecutor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true, // pure test double (R2 M-6)
  async execute() {
    return { status: "DONE", result: { ok: 1 } } satisfies ExecutionOutcome;
  },
};
registerExecutor(okExecutor); // test.step resolvable alongside system.*

/**
 * Real-path deps: instance state derives from the journal
 * (journalInstancePort + startProcess) — the e2e shape.
 */
function mkDeps(
  wf: RuntimeWorkflowDefinition,
  over: Partial<SweeperDeps & ProcessRuntimeDeps> = {},
) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const resolveWorkflow = () => wf;
  const deps: SweeperDeps & ProcessRuntimeDeps = {
    journal,
    instances: journalInstancePort(journal, resolveWorkflow),
    resolveWorkflow,
    resolveExecutor,
    allowUnconstrainedActor: true, // 245-9 C-1 opt-out: no auth here
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    // R3 H-5: required startProcess seams — open test posture.
    authorizeStart: () => ({ ok: true as const }),
    resolveStartVersion: () => undefined,
    now: () => T,
    ...over,
  };
  return { deps, journal };
}

async function boot(
  deps: SweeperDeps & ProcessRuntimeDeps,
  wf: RuntimeWorkflowDefinition,
  pid = "proc-1",
) {
  const r = await startProcess(
    {
      workflowId: wf.workflowId,
      version: wf.version,
      initiator: AGENT_A,
      processInstanceId: pid,
    },
    deps,
  );
  expect(r.ok).toBe(true);
}

describe("system.wait (245-6)", () => {
  it("reach → DEFERRED+journal PENDING; at wake → DONE; next step unlocks", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps(WAIT_WF);
    await boot(deps, WAIT_WF);
    const until = new Date(T + 60_000).toISOString();
    const cmd = mkCmd({ stepId: "wait-1", payload: { until } });

    const out = await dispatch(cmd, deps);
    expect(out.status).toBe("PENDING");
    expect(out.scheduledAtMs).toBe(T + 60_000);
    let row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("PENDING");
    expect(row?.scheduledAtMs).toBe(T + 60_000);
    // step not advanced yet
    let view = await getProcess("proc-1", deps);
    expect(view?.instance.currentSteps).toEqual(["wait-1"]);

    T += 61_000;
    const res = await sweepOnce(deps);
    expect(res.dispatched).toBe(1);
    row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("DONE");
    view = await getProcess("proc-1", deps);
    expect(view?.instance.currentSteps).toEqual(["a"]);
  });

  it("restart-emulation: fresh deps + same journal still wakes the row", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps(WAIT_WF);
    await boot(deps, WAIT_WF);
    const cmd = mkCmd({ stepId: "wait-1", payload: { until: new Date(T + 30_000).toISOString() } });
    await dispatch(cmd, deps);
    // "restart": brand-new deps object, same durable journal.
    T += 31_000;
    const { deps: rebooted } = mkDeps(WAIT_WF, { journal });
    const res = await sweepOnce(rebooted);
    expect(res.dispatched).toBe(1);
    expect((await journal.getByCommandId(cmd.commandId))?.status).toBe("DONE");
  });

  it("no until anywhere → DENIED WAIT_INVALID_PAYLOAD (245-9: boundary refusal is a denial leg)", async () => {
    const { deps } = mkDeps(WAIT_WF); // WAIT_WF pins no config.until → payload is the fallback
    await boot(deps, WAIT_WF);
    const bad = await dispatch(mkCmd({ stepId: "wait-1", payload: {} }), deps);
    expect(bad.status).toBe("DENIED");
    expect(bad.reasonCode).toBe("WAIT_INVALID_PAYLOAD");
    const badTs = await dispatch(
      mkCmd({ stepId: "wait-1", payload: { until: "not-a-date" } }),
      deps,
    );
    expect(badTs.status).toBe("DENIED");
    expect(badTs.reasonCode).toBe("WAIT_INVALID_PAYLOAD");
  });

  it("config.until pins the wake — a hostile payload until cannot move it (245-9 M-3)", async () => {
    const PINNED: RuntimeWorkflowDefinition = {
      ...WAIT_WF,
      steps: WAIT_WF.steps.map((s) =>
        s.stepId === "wait-1"
          ? { ...s, config: { until: new Date(1_000_000 + 60_000).toISOString() } }
          : s,
      ),
    };
    const { deps, journal } = mkDeps(PINNED);
    await boot(deps, PINNED);
    // Payload claims "already due" — config wins, step still defers.
    const w = await dispatch(
      mkCmd({ stepId: "wait-1", payload: { until: new Date(0).toISOString() } }),
      deps,
    );
    expect(w.status).toBe("PENDING");
    const row = (await journal.listByInstance("proc-1")).find(
      (r) => r.stepId === "wait-1",
    );
    expect(row?.status).toBe("PENDING");
    // config-pinned wake, not the payload's epoch.
    expect(row?.scheduledAtMs).toBe(1_000_000 + 60_000);
  });
});

describe("system.timeout (245-6)", () => {
  it("armed → DEFERRED; deadline fires → DONE {timedOut} → timeout-path step", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps(TIMEOUT_WF);
    await boot(deps, TIMEOUT_WF);
    await dispatch(mkCmd({ stepId: "a" }), deps); // complete a first
    const deadline = new Date(T + 60_000).toISOString();
    const out = await dispatch(mkCmd({ stepId: "to-1", payload: { deadline } }), deps);
    expect(out.status).toBe("PENDING"); // armed, waiting

    T += 61_000;
    await sweepOnce(deps);
    const toRow = (await journal.listByInstance("proc-1")).find((r) => r.stepId === "to-1");
    expect(toRow?.status).toBe("DONE");
    expect((toRow?.result as { timedOut?: boolean })?.timedOut).toBe(true);
    const view = await getProcess("proc-1", deps);
    expect(view?.instance.currentSteps).toEqual(["escalate"]);
  });

  it("terminal timeout (no continuation) → FAILED STEP_TIMEOUT", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps(TERMINAL_TIMEOUT_WF);
    await boot(deps, TERMINAL_TIMEOUT_WF);
    await dispatch(mkCmd({ stepId: "a" }), deps);
    const deadline = new Date(T + 60_000).toISOString();
    await dispatch(mkCmd({ stepId: "to-1", payload: { deadline } }), deps);
    T += 61_000;
    await sweepOnce(deps);
    const toRow = (await journal.listByInstance("proc-1")).find((r) => r.stepId === "to-1");
    expect(toRow?.status).toBe("FAILED");
    expect(toRow?.lastError).toMatch(/STEP_TIMEOUT/);
    const view = await getProcess("proc-1", deps);
    expect(view?.instance.status).toBe("FAILED");
  });

  it("deadline already past at reach → fires immediately", async () => {
    T = 1_000_000;
    const { deps } = mkDeps(TIMEOUT_WF);
    await boot(deps, TIMEOUT_WF);
    await dispatch(mkCmd({ stepId: "a" }), deps);
    const out = await dispatch(
      mkCmd({ stepId: "to-1", payload: { deadline: new Date(T - 1).toISOString() } }),
      deps,
    );
    expect(out.status).toBe("DONE");
    expect((out.result as { timedOut?: boolean }).timedOut).toBe(true);
  });
});

describe("system.notify (245-6)", () => {
  const NOTIFY_WF: RuntimeWorkflowDefinition = {
    workflowId: "test-notify",
    version: "1.0.0",
    domain: "test",
    steps: [
      { stepId: "n-1", stepType: "system.notify", dependsOn: [], policyRefs: [] },
    ],
  };

  it("no NotifyPort → bounded FAILED, never silent", async () => {
    const { deps } = mkDeps(NOTIFY_WF);
    await boot(deps, NOTIFY_WF);
    const out = await dispatch(
      mkCmd({ stepId: "n-1", payload: { channel: "telegram", message: "hi" } }),
      deps,
    );
    expect(out.status).toBe("FAILED");
    expect(out.reasonCode).toBe("NOTIFY_CHANNEL_UNCONFIGURED");
  });

  it("NotifyPort.send receives {channel,message} → DONE", async () => {
    const sent: { channel: string; message: string }[] = [];
    const notifyPort: NotifyPort = {
      async send(req) {
        sent.push(req);
        return { status: "DONE", result: { delivered: true } };
      },
    };
    const { deps } = mkDeps(NOTIFY_WF, {
      executorDeps: { notifyPort },
    });
    await boot(deps, NOTIFY_WF);
    const out = await dispatch(
      mkCmd({ stepId: "n-1", payload: { channel: "telegram", message: "hi" } }),
      deps,
    );
    expect(out.status).toBe("DONE");
    expect(sent).toEqual([{ channel: "telegram", message: "hi" }]);
  });
});

describe("system.gate (245-6)", () => {
  const GATE_WF: RuntimeWorkflowDefinition = {
    workflowId: "test-gate",
    version: "1.0.0",
    domain: "test",
    steps: [
      { stepId: "g-1", stepType: "system.gate", dependsOn: [], policyRefs: [] },
      { stepId: "a", stepType: "test.step", dependsOn: ["g-1"], policyRefs: [] },
    ],
  };
  const gateCmd = () => mkCmd({ stepId: "g-1" });

  it("no GatePort → fail-closed DEFERRED, never releases (245-9 M-9)", async () => {
    // Absent provider = "wait for wiring", not a FAILED mark on every
    // process reaching the gate — the step re-checks on sweeper ticks.
    const { deps, journal } = mkDeps(GATE_WF);
    await boot(deps, GATE_WF);
    const out = await dispatch(gateCmd(), deps);
    expect(out.status).toBe("PENDING");
    expect(out.scheduledAtMs).toBeGreaterThan(T); // re-check scheduled
    const row = (await journal.listByInstance("proc-1")).find(
      (r) => r.stepId === "g-1",
    );
    expect(row?.lastError).toContain("GATE_PROVIDER_UNCONFIGURED");
  });

  it("RELEASE → DONE; REJECT → FAILED GATE_REJECTED", async () => {
    let verdict: "RELEASE" | "REJECT" = "RELEASE";
    const gatePort: GatePort = { async evaluate() { return { verdict }; } };
    const { deps } = mkDeps(GATE_WF, { executorDeps: { gatePort } });
    await boot(deps, GATE_WF);
    expect((await dispatch(gateCmd(), deps)).status).toBe("DONE");
    // REJECT on a fresh instance — a second command on a DONE step is
    // honestly STEP_ALREADY_DONE, not an executor verdict.
    verdict = "REJECT";
    await boot(deps, GATE_WF, "proc-2");
    const rej = await dispatch(
      mkCmd({ stepId: "g-1", processInstanceId: "proc-2" }),
      deps,
    );
    expect(rej.status).toBe("FAILED");
    expect(rej.reasonCode).toBe("GATE_REJECTED");
  });

  it("HOLD → DEFERRED re-check (journal PENDING, sweeper re-drives)", async () => {
    T = 1_000_000;
    let verdict: "HOLD" | "RELEASE" = "HOLD";
    const gatePort: GatePort = { async evaluate() { return { verdict }; } };
    const { deps, journal } = mkDeps(GATE_WF, { executorDeps: { gatePort } });
    await boot(deps, GATE_WF);
    const out = await dispatch(gateCmd(), deps);
    expect(out.status).toBe("PENDING");
    expect(out.scheduledAtMs).toBe(T + 60_000);
    T += 61_000;
    verdict = "RELEASE";
    await sweepOnce(deps);
    const row = (await journal.listByInstance("proc-1")).find((r) => r.stepId === "g-1");
    expect(row?.status).toBe("DONE");
  });
});

describe("executor registry (245-6)", () => {
  it("system.* resolve to built-ins without domain registration", () => {
    expect(resolveExecutor("system.wait")?.stepTypes).toEqual(["system.wait"]);
    expect(resolveExecutor("system.timeout")).toBeTruthy();
    expect(resolveExecutor("system.notify")).toBeTruthy();
    expect(resolveExecutor("system.gate")).toBeTruthy();
    expect(resolveExecutor("supply-chain.handoff")).toBeUndefined();
  });

  it("re-registering same stepType with a different port → EXECUTOR_CONFLICT", () => {
    resetExecutorsForTests();
    const a: ExecutorPort = { stepTypes: ["x.y"], async execute() { return { status: "DONE" }; } };
    const b: ExecutorPort = { stepTypes: ["x.y"], async execute() { return { status: "DONE" }; } };
    registerExecutor(a);
    registerExecutor(a); // same port — idempotent
    expect(() => registerExecutor(b)).toThrow(/EXECUTOR_CONFLICT/);
    // restore: module side-effect won't re-run — re-register explicitly
    resetExecutorsForTests();
    for (const e of [waitExecutor, timeoutExecutor, notifyExecutor, gateExecutor, okExecutor]) {
      registerExecutor(e);
    }
  });
});
