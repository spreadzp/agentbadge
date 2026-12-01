import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ExecutorPort,
  ExecutionOutcome,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import {
  dispatch,
  dispatchSystem,
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import { withProcessLock } from "../../src/server/lib/process-runtime/locks.js";

const AGENT_A: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "a" },
  ],
};
const AGENT_B: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "b" },
  ],
};
const SYSTEM: ActorRef = {
  type: "SYSTEM",
  externalReferences: [
    { namespace: "test:system", referenceType: "id", value: "rt" },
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

function mkCmd(over: Partial<ExecutionCommand> = {}): ExecutionCommand {
  return {
    commandId: randomUUID(),
    processInstanceId: "proc-1",
    stepId: "a",
    kind: "CompleteStep",
    payload: {},
    actorRef: AGENT_A,
    issuedAt: new Date().toISOString(),
    ...over,
  };
}

function mkInstance(over: Partial<ProcessInstance> = {}): ProcessInstance {
  return {
    id: "proc-1",
    workflowId: "test-wf",
    version: "1.0.0",
    currentSteps: ["a"],
    status: "ACTIVE",
    ...over,
  };
}

interface FakeExecutor extends ExecutorPort {
  calls: ExecutionCommand[];
  outcome: ExecutionOutcome | (() => Promise<ExecutionOutcome>);
  /** Max concurrent executions observed — reentrancy probe. */
  maxConcurrent: number;
  inFlight: number;
}
function mkExecutor(outcome: ExecutionOutcome | (() => Promise<ExecutionOutcome>)): FakeExecutor {
  const ex: FakeExecutor = {
    stepTypes: ["test.step"],
    // Pure test double — opts out of the durable-journal guard (R2 M-6).
    allowsVolatileJournal: true,
    calls: [],
    outcome,
    maxConcurrent: 0,
    inFlight: 0,
    async execute(command) {
      ex.calls.push(command);
      ex.inFlight += 1;
      ex.maxConcurrent = Math.max(ex.maxConcurrent, ex.inFlight);
      try {
        return typeof ex.outcome === "function" ? await ex.outcome() : ex.outcome;
      } finally {
        ex.inFlight -= 1;
      }
    },
  };
  return ex;
}

function mkDeps(over: Partial<DispatchDeps> & { executor?: FakeExecutor } = {}) {
  const executor = over.executor ?? mkExecutor({ status: "DONE", result: { ok: 1 } });
  const instances = new Map<string, ProcessInstance>();
  const deps: DispatchDeps = {
    journal: new InMemoryJournalStore(),
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: () => WF,
    resolveExecutor: () => executor,
    // 245-9 audit C-1: actor-lookup is fail-closed by default; tests
    // that don't exercise ownership opt out explicitly.
    allowUnconstrainedActor: true,
    // R3 H-5: seam is required — test posture trusts the asserted
    // actorRef (the seam itself is exercised by remediation tests).
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    now: () => Date.now(),
    ...over,
  };
  return { deps, executor, instances };
}

describe("withProcessLock (245-3)", () => {
  it("serializes per key, parallel across keys", async () => {
    const inflight = new Map<string, number>();
    let maxPerKey = 0;
    let sawParallel = false;
    const run = (key: string) =>
      withProcessLock(key, async () => {
        const v = (inflight.get(key) ?? 0) + 1;
        inflight.set(key, v);
        maxPerKey = Math.max(maxPerKey, v);
        if ([...inflight.values()].reduce((a, b) => a + b, 0) > 1) {
          sawParallel = true;
        }
        await new Promise((r) => setTimeout(r, 10));
        inflight.set(key, v - 1);
      });
    await Promise.all([run("i1"), run("i1"), run("i1"), run("i2")]);
    expect(maxPerKey).toBe(1); // never reentrant on one instance
    expect(sawParallel).toBe(true); // but i2 ran alongside i1
  });
});

describe("dispatch (245-3)", () => {
  it("happy path: PENDING→RUNNING→DONE journal + executor result", async () => {
    const { deps, executor, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DONE");
    expect(r.result).toEqual({ ok: 1 });
    expect(r.replayed).toBe(false);
    expect(executor.calls).toHaveLength(1);
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row?.status).toBe("DONE");
    expect(row?.result).toEqual({ ok: 1 });
  });

  it("dedup: repeated commandId replays the recorded result, executor once", async () => {
    const { deps, executor, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const cmd = mkCmd();
    const first = await dispatch(cmd, deps);
    const again = await dispatch(cmd, deps);
    expect(first.status).toBe("DONE");
    expect(again.status).toBe("DONE");
    expect(again.replayed).toBe(true);
    expect(again.result).toEqual({ ok: 1 });
    expect(executor.calls).toHaveLength(1);
  });

  it("dedup while in-flight: concurrent repeat → IN_FLIGHT, executor once", async () => {
    let release!: () => void;
    const gate = new Promise<ExecutionOutcome>((r) => {
      release = () => r({ status: "DONE" });
    });
    const executor = mkExecutor(() => gate);
    const { deps, instances } = mkDeps({ executor });
    instances.set("proc-1", mkInstance());
    const cmd = mkCmd();
    const p1 = dispatch(cmd, deps);
    await new Promise((r) => setTimeout(r, 5));
    const second = await dispatch(cmd, deps);
    expect(second.replayed).toBe(true);
    expect(second.status).toBe("IN_FLIGHT");
    release();
    await p1;
    expect(executor.calls).toHaveLength(1);
  });

  it("parallel dispatches on one instance serialize (executor never reentrant)", async () => {
    const executor = mkExecutor(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { status: "DONE" };
    });
    const { deps, instances } = mkDeps({ executor });
    instances.set("proc-1", mkInstance());
    const [r1, r2] = await Promise.all([
      dispatch(mkCmd(), deps),
      dispatch(mkCmd(), deps),
    ]);
    // serialized — the second is DENIED either way: pre-insert the
    // gate sees the sibling's row under the pid lock (R7 M-3), or
    // post-claim if the first already landed DONE.
    expect(executor.maxConcurrent).toBe(1);
    expect(r1.status).toBe("DONE");
    expect(r2.status).toBe("DENIED");
    expect(["STEP_IN_FLIGHT", "STEP_ALREADY_DONE"]).toContain(
      r2.reasonCode,
    );
  });

  it("nonexistent instance → DENIED INSTANCE_NOT_FOUND, no journal row", async () => {
    const { deps } = mkDeps();
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("INSTANCE_NOT_FOUND");
    // R3 H-3: commands for nonexistent processes never enter the journal —
    // a ghost row would poison latestByStep for any later same-step write.
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row).toBeNull();
  });

  it("terminal instance → DENIED INSTANCE_NOT_ACTIVE", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance({ status: "COMPLETED" }));
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("INSTANCE_NOT_ACTIVE");
  });

  it("non-owner actor → DENIED ACTOR_MISMATCH", async () => {
    const { deps, executor, instances } = mkDeps({
      expectedActor: () => ({ kind: "actor" as const, actor: AGENT_B }),
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps); // actorRef = AGENT_A
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_MISMATCH");
    expect(executor.calls).toHaveLength(0);
  });

  it("shared externalReference → same actor → ALLOW", async () => {
    const { deps, executor, instances } = mkDeps({
      expectedActor: () => ({ kind: "actor" as const, actor: AGENT_B }),
    });
    instances.set("proc-1", mkInstance());
    const shared: ActorRef = {
      type: "AI_AGENT",
      externalReferences: [
        { namespace: "test:agents", referenceType: "id", value: "b" },
        { namespace: "test:agents", referenceType: "id", value: "x" },
      ],
    };
    const r = await dispatch(mkCmd({ actorRef: shared }), deps);
    expect(r.status).toBe("DONE");
    expect(executor.calls).toHaveLength(1);
  });

  it("system kind via the EXTERNAL entry → DENIED SYSTEM_KIND_EXTERNAL (245-9 C-1)", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    // Even a correctly-formed sys: id can't ride the caller path —
    // system commands only exist through dispatchSystem.
    const cmd = mkCmd({
      kind: "WakeStep",
      actorRef: SYSTEM,
      commandId: "sys:WakeStep:proc-1:a:1",
    });
    const r = await dispatch(cmd, deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("SYSTEM_KIND_EXTERNAL");
  });

  it("dispatchSystem: system kind + domain actor → DENIED ACTOR_TYPE_MISMATCH", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const r = await dispatchSystem(
      mkCmd({ kind: "WakeStep", commandId: "sys:WakeStep:proc-1:a:1" }),
      deps,
    );
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_TYPE_MISMATCH");
  });

  it("domain kind with SYSTEM actorRef → DENIED", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd({ actorRef: SYSTEM }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_TYPE_MISMATCH");
  });

  it("dependsOn unsatisfied → DENIED DEPS_UNSATISFIED; satisfied after dep DONE", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance({ currentSteps: ["a", "b"] }));
    const denied = await dispatch(mkCmd({ stepId: "b" }), deps);
    expect(denied.status).toBe("DENIED");
    expect(denied.reasonCode).toBe("DEPS_UNSATISFIED");
    expect(denied.message).toContain("a");
    // complete dep, then b goes through
    await dispatch(mkCmd({ stepId: "a" }), deps);
    const ok = await dispatch(mkCmd({ stepId: "b" }), deps);
    expect(ok.status).toBe("DONE");
  });

  it("step already DONE → DENIED STEP_ALREADY_DONE", async () => {
    const { deps, executor, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    await dispatch(mkCmd(), deps);
    const r = await dispatch(mkCmd(), deps); // different commandId, same step
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_ALREADY_DONE");
    expect(executor.calls).toHaveLength(1);
  });

  it("unknown stepId → DENIED STEP_NOT_FOUND", async () => {
    const { deps, instances } = mkDeps();
    instances.set("proc-1", mkInstance({ currentSteps: ["a", "ghost"] }));
    const r = await dispatch(mkCmd({ stepId: "ghost" }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_NOT_FOUND");
  });

  it("no policy registered → ALLOW after system checks", async () => {
    const { deps, executor, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DONE");
    expect(executor.calls).toHaveLength(1);
  });

  it("policy DENY → DENIED with policy reasonCode", async () => {
    const { deps, executor, instances } = mkDeps({
      policy: {
        evaluate: async () => ({
          verdict: "DENY",
          reasonCode: "GEO_BLOCK",
          message: "region not permitted",
        }),
      },
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("GEO_BLOCK");
    expect(executor.calls).toHaveLength(0);
  });

  it("policy REQUIRE_APPROVAL → AWAITING_APPROVAL, journal PENDING+scheduled", async () => {
    const { deps, executor, instances } = mkDeps({
      policy: { evaluate: async () => ({ verdict: "REQUIRE_APPROVAL" }) },
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("AWAITING_APPROVAL");
    expect(r.reasonCode).toBe("POLICY_REQUIRES_APPROVAL");
    expect(executor.calls).toHaveLength(0);
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row?.status).toBe("PENDING");
    expect(row?.scheduledAtMs).toBeGreaterThan(Date.now());
  });

  it("delegation/consent stubs: absent → pass; DENY verdict → typed DENY", async () => {
    const { deps: d1, instances: i1 } = mkDeps();
    i1.set("proc-1", mkInstance());
    expect((await dispatch(mkCmd(), d1)).status).toBe("DONE");

    const { deps: d2, instances: i2 } = mkDeps({
      consent: {
        check: async () => ({
          allowed: false,
          reasonCode: "CONSENT_MISSING",
          message: "no consent on file",
        }),
      },
    });
    i2.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), d2);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("CONSENT_MISSING");
  });

  it("unresolvable stepType → DENIED EXECUTOR_UNRESOLVED (fail-closed)", async () => {
    const { deps, instances } = mkDeps({ resolveExecutor: () => undefined });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("EXECUTOR_UNRESOLVED");
  });

  it("executor FAILED outcome → journal FAILED with reasonCode", async () => {
    const executor = mkExecutor({
      status: "FAILED",
      reasonCode: "HOP_NOT_PAID",
      message: "guard rejected",
    });
    const { deps, instances } = mkDeps({ executor });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("FAILED");
    expect(r.reasonCode).toBe("HOP_NOT_PAID");
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row?.status).toBe("FAILED");
  });

  it("executor DEFERRED → PENDING journal + scheduledAtMs (sweeper wake)", async () => {
    const at = new Date(Date.now() + 300_000).toISOString();
    const executor = mkExecutor({ status: "DEFERRED", scheduledAt: at });
    const { deps, instances } = mkDeps({ executor });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("PENDING");
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row?.status).toBe("PENDING");
    expect(row?.scheduledAtMs).toBeGreaterThan(Date.now());
  });

  it("executor throws → FAILED EXECUTOR_ERROR, never propagates", async () => {
    const executor = mkExecutor(async () => {
      throw new Error("boom");
    });
    const { deps, instances } = mkDeps({ executor });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("FAILED");
    expect(r.reasonCode).toBe("EXECUTOR_ERROR");
    const row = await deps.journal.getByCommandId(r.commandId);
    expect(row?.status).toBe("FAILED");
    expect(row?.lastError).toContain("boom");
  });
});
