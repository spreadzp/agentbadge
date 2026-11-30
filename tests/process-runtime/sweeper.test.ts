import { describe, expect, it, vi } from "vitest";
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
import { dispatch } from "../../src/server/lib/process-runtime/dispatch.js";
import {
  backoffMs,
  resetProcessSweeperForTests,
  startProcessSweeper,
  stopProcessSweeper,
  sweepOnce,
  SWEEP_RETRY_BASE_MS,
  type SweeperDeps,
} from "../../src/server/lib/process-runtime/sweeper.js";

const AGENT_A: ActorRef = {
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

let T = 1_000_000;

function mkCmd(over: Partial<ExecutionCommand> = {}): ExecutionCommand {
  return {
    commandId: randomUUID(),
    processInstanceId: "proc-1",
    stepId: "a",
    kind: "CompleteStep",
    payload: { n: 1 },
    actorRef: AGENT_A,
    issuedAt: new Date(T).toISOString(),
    ...over,
  };
}

interface FakeExecutor extends ExecutorPort {
  calls: ExecutionCommand[];
  outcome: ExecutionOutcome | (() => Promise<ExecutionOutcome>);
}
function mkExecutor(
  outcome: ExecutionOutcome | (() => Promise<ExecutionOutcome>) = {
    status: "DONE",
    result: { ok: 1 },
  },
): FakeExecutor {
  return {
    stepTypes: ["test.step"],
  allowsVolatileJournal: true, // pure test double (R2 M-6)
    calls: [],
    outcome,
    async execute(command) {
      this.calls.push(command);
      return typeof this.outcome === "function" ? this.outcome() : this.outcome;
    },
  };
}

function mkDeps(
  over: Partial<SweeperDeps> & { executor?: FakeExecutor; journal?: InMemoryJournalStore } = {},
) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const executor = over.executor ?? mkExecutor();
  const instances = new Map<string, ProcessInstance>([
    [
      "proc-1",
      {
        id: "proc-1",
        workflowId: "test-wf",
        version: "1.0.0",
        currentSteps: ["a"],
        status: "ACTIVE",
      },
    ],
  ]);
  const deps: SweeperDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: () => WF,
    resolveExecutor: () => executor,
    allowUnconstrainedActor: true, // 245-9 C-1 opt-out: no auth here
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    now: () => T,
    ...over,
  };
  return { deps, journal, executor, instances };
}

/** Insert a PENDING row the way dispatch does: payload = whole command. */
async function insertPending(
  journal: InMemoryJournalStore,
  command: ExecutionCommand,
  scheduledAtMs?: number | null,
) {
  return journal.insert({
    commandId: command.commandId,
    processInstanceId: command.processInstanceId,
    stepId: command.stepId,
    kind: command.kind,
    payload: command,
    scheduledAtMs: scheduledAtMs ?? null,
  });
}

describe("sweeper leg 1: due PENDING drain (245-5)", () => {
  it("due scheduled row → resumeCommand → executor runs, row DONE", async () => {
    T = 1_000_000;
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, T - 1); // due 1ms ago

    const res = await sweepOnce(deps);
    expect(res).toMatchObject({ due: 1, dispatched: 1, failed: 0, errors: [] });
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0].commandId).toBe(cmd.commandId);
    const row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("DONE");
  });

  it("future scheduled row is untouched", async () => {
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, T + 60_000);
    const res = await sweepOnce(deps);
    expect(res.due).toBe(0);
    expect(executor.calls).toHaveLength(0);
    expect((await journal.getByCommandId(cmd.commandId))?.status).toBe("PENDING");
  });

  it("null-scheduledAt PENDING row (crash between insert and claim) drains", async () => {
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, null);
    const res = await sweepOnce(deps);
    expect(res).toMatchObject({ due: 1, dispatched: 1 });
    expect(executor.calls).toHaveLength(1);
  });

  it("re-dispatch replays the ORIGINAL command verbatim (actorRef intact)", async () => {
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd({ payload: { money: "12.50" } });
    await insertPending(journal, cmd, T - 1);
    await sweepOnce(deps);
    expect(executor.calls[0].actorRef).toEqual(AGENT_A);
    expect(executor.calls[0].payload).toEqual({ money: "12.50" });
    expect(executor.calls[0].issuedAt).toBe(cmd.issuedAt);
  });

  it("dedup: a racing dispatch on a due row resolves replay, never re-executes", async () => {
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, T - 1);
    const out = await dispatch(cmd, deps);
    expect(out.replayed).toBe(true);
    expect(out.status).toBe("PENDING");
    expect(executor.calls).toHaveLength(0);
  });

  it("idempotent: second sweep on a DONE row does not re-execute", async () => {
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, T - 1);
    await sweepOnce(deps);
    const res2 = await sweepOnce(deps);
    expect(executor.calls).toHaveLength(1);
    expect(res2.due).toBe(0);
  });

  it("unparsable row payload → terminal FAILED, never re-loops", async () => {
    const { deps, journal, executor } = mkDeps();
    await journal.insert({
      commandId: "bad-1",
      processInstanceId: "proc-1",
      stepId: "a",
      kind: "CompleteStep",
      payload: { not: "a command" },
      scheduledAtMs: T - 1,
    });
    const res = await sweepOnce(deps);
    expect(res).toMatchObject({ due: 1, failed: 1 });
    const row = await journal.getByCommandId("bad-1");
    // R6 M-9: corrupt rows land CANCELLED like the claim path — a
    // corrupt row is not a step failure and must not become a
    // malformed retry source.
    expect(row?.status).toBe("CANCELLED");
    expect(row?.lastError).toMatch(/COMMAND_UNPARSABLE/);
    const res2 = await sweepOnce(deps);
    expect(res2.due).toBe(0);
    expect(executor.calls).toHaveLength(0);
  });
});

describe("sweeper leg 2: expired-lease recovery (245-5)", () => {
  /** Insert + claim with an already-expired lease → RUNNING zombie row. */
  async function zombie(
    journal: InMemoryJournalStore,
    command: ExecutionCommand,
  ) {
    await insertPending(journal, command);
    const claimed = await journal.claim(command.commandId, {
      owner: "dead-worker",
      untilMs: T - 1,
    });
    expect(claimed?.status).toBe("RUNNING");
  }

  it("expired lease → reschedule PENDING, attempt+1, backoff wake", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps();
    const cmd = mkCmd();
    await zombie(journal, cmd);
    const res = await sweepOnce(deps);
    expect(res).toMatchObject({ recovered: 1, failed: 0 });
    const row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("PENDING");
    expect(row?.attempt).toBe(2);
    expect(row?.scheduledAtMs).toBe(T + SWEEP_RETRY_BASE_MS);
    expect(row?.lastError).toBe("lease_expired");
  });

  it("attempt>=maxAttempts → FAILED terminal with LEASE_EXPIRED_MAX_ATTEMPTS", async () => {
    const { deps, journal } = mkDeps({ maxAttempts: 1 });
    const cmd = mkCmd();
    await zombie(journal, cmd); // attempt=1 >= max=1
    const res = await sweepOnce(deps);
    expect(res).toMatchObject({ failed: 1, recovered: 0 });
    const row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("FAILED");
    expect(row?.lastError).toMatch(/LEASE_EXPIRED_MAX_ATTEMPTS/);
  });

  it("healthy RUNNING lease (not expired) is untouched", async () => {
    const { deps, journal } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd);
    await journal.claim(cmd.commandId, { owner: "w", untilMs: T + 60_000 });
    const res = await sweepOnce(deps);
    expect(res.recovered + res.failed).toBe(0);
    expect((await journal.getByCommandId(cmd.commandId))?.status).toBe("RUNNING");
  });

  it("crashed-lease row re-executes after its backoff wake (attempt 2)", async () => {
    T = 1_000_000;
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await zombie(journal, cmd);
    await sweepOnce(deps);
    expect(executor.calls).toHaveLength(0); // rescheduled, not run
    T += SWEEP_RETRY_BASE_MS + 1; // past the backoff wake
    const res = await sweepOnce(deps);
    expect(res.dispatched).toBe(1);
    expect(executor.calls).toHaveLength(1);
    expect((await journal.getByCommandId(cmd.commandId))?.status).toBe("DONE");
    expect((await journal.getByCommandId(cmd.commandId))?.attempt).toBe(2);
  });
});

describe("sweeper resilience + timer (245-5)", () => {
  it("one row's error never kills the pass — later rows still drain", async () => {
    const { deps, journal, executor } = mkDeps();
    const bad = mkCmd({ stepId: "zzz" }); // STEP_NOT_FOUND → DENIED, fine
    const good = mkCmd();
    await insertPending(journal, bad, T - 1);
    await insertPending(journal, good, T - 1);
    // Force a throw on the first row by breaking journal claim once.
    const origClaim = journal.claim.bind(journal);
    let thrown = false;
    journal.claim = async (id, lease) => {
      if (!thrown && id === bad.commandId) {
        thrown = true;
        throw new Error("db blip");
      }
      return origClaim(id, lease);
    };
    const res = await sweepOnce(deps);
    // R2 M-3: a store blip on claim is honest IN_FLIGHT — the row
    // stays PENDING for the next tick, not a swept error and not
    // a spurious failure mark.
    expect(res.errors).toHaveLength(0);
    expect(res.skipped).toBe(1);
    expect(executor.calls).toHaveLength(1); // good row still ran
  });

  it("backoffMs: exponential with cap", () => {
    expect(backoffMs(1, 5_000, 300_000)).toBe(5_000);
    expect(backoffMs(2, 5_000, 300_000)).toBe(10_000);
    expect(backoffMs(7, 5_000, 300_000)).toBe(300_000);
    expect(backoffMs(99, 5_000, 300_000)).toBe(300_000);
  });

  it("startProcessSweeper: interval + unref + running-guard, disabled → noop", async () => {
    resetProcessSweeperForTests();
    const tick = vi.fn();
    const unref = vi.fn();
    const setIv = vi.fn((cb: () => void, _ms: number) => {
      tick.mockImplementation(cb);
      return { unref } as unknown as ReturnType<typeof setInterval>;
    });
    const { deps, journal, executor } = mkDeps();
    const cmd = mkCmd();
    await insertPending(journal, cmd, T - 1);

    // 245-9 audit M-11: start is fail-closed — enabled must be
    // explicitly true, an absent flag is a no-op like disabled.
    startProcessSweeper({ ...deps, intervalMs: 50, setIntervalImpl: setIv });
    expect(setIv).toHaveBeenCalledTimes(0);
    startProcessSweeper({
      ...deps,
      enabled: true,
      intervalMs: 50,
      setIntervalImpl: setIv,
    });
    expect(setIv).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1); // lesson N-7/225

    tick(); // fire one interval tick
    await vi.waitFor(() => {
      expect(executor.calls.length).toBe(1);
    });

    // disabled gate → no timer
    resetProcessSweeperForTests();
    startProcessSweeper({ ...deps, enabled: false, setIntervalImpl: setIv });
    expect(setIv).toHaveBeenCalledTimes(1); // unchanged

    stopProcessSweeper();
    resetProcessSweeperForTests();
  });
});
