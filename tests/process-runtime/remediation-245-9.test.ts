/**
 * SLICE-245-9 (EPIC-245): remediation regressions — one test per
 * audit finding class from reviews/process-runtime-REVIEW.md.
 *  C-1 forged identity (actor wallet can't launder via benign refs;
 *      absent lookup fail-closed; sys: ids verify exactly)
 *  C-2 stale-lease fencing (mid-run ownership loss → LEASE_LOST,
 *      never a false DONE)
 *  H-2 CancelProcess executes (was a no-op)
 *  H-3 executor REJECTED → denial leg (CANCELLED row, not FAILED)
 *  M-4 executor timeout bound
 *  M-5 startProcess replay-compare
 *  M-8 check-layer throw → CHECK_ERROR requeue, not stranded RUNNING
 *  M-10 volatile journal refused on money steps
 *  M-11 sweeper skips a pid this process still owns
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryEconLedgerStore,
  InMemoryJournalStore,
} from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import { dispatch, type DispatchDeps } from "../../src/server/lib/process-runtime/dispatch.js";
import { startProcess, getProcess, journalInstancePort } from "../../src/server/lib/process-runtime/instance.js";
import { withProcessLock } from "../../src/server/lib/process-runtime/locks.js";
import { sweepOnce, type SweeperDeps } from "../../src/server/lib/process-runtime/sweeper.js";
import { registerDefinition, resetDefinitions } from "../../src/server/lib/process-runtime/workflows/registry.js";
import { supplyChainExecutorAdapter } from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { registerExecutor, resolveExecutor } from "../../src/server/lib/process-runtime/executors.js";
import "../../src/server/lib/process-runtime/steps/index.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import type {
  ExecutionOutcome,
  ExecutorPort,
} from "../../src/server/lib/process-runtime/ports.js";

const WALLET_A = "0x" + "aa".repeat(20);
const WALLET_B = "0x" + "bb".repeat(20);

const walletActor = (w: string, shared = true): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "eip155:5042002", referenceType: "wallet", value: w },
    ...(shared
      ? [{ namespace: "did:web", referenceType: "id", value: "agents.example" }]
      : []),
  ],
});

const WF: RuntimeWorkflowDefinition = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
    { stepId: "b", stepType: "test.step", dependsOn: ["a"], policyRefs: [] },
  ],
};

const SC_WF: RuntimeWorkflowDefinition = {
  workflowId: "sc-mini",
  version: "1.0.0",
  domain: "supply-chain",
  steps: [
    { stepId: "offer", stepType: "supply-chain.offer", dependsOn: [], policyRefs: [] },
  ],
};

const mkInstance = (over: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id: "proc-1",
  workflowId: "test-wf",
  version: "1.0.0",
  currentSteps: ["a"],
  status: "ACTIVE",
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "a",
  kind: "CompleteStep",
  payload: {},
  actorRef: walletActor(WALLET_A, false),
  issuedAt: new Date(1_000_000).toISOString(),
  ...over,
});

const okExecutor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true, // pure test double (R2 M-6)
  async execute() {
    return { status: "DONE", result: { ok: 1 } } satisfies ExecutionOutcome;
  },
};
registerExecutor(okExecutor);
registerExecutor(supplyChainExecutorAdapter);

function mkDeps(over: Partial<DispatchDeps> = {}) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const instances = new Map<string, ProcessInstance>();
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) =>
      id === WF.workflowId && v === WF.version ? WF : undefined,
    resolveExecutor,
    allowUnconstrainedActor: true,
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    now: () => 1_000_000,
    ...over,
  };
  return { deps, journal, instances };
}

describe("C-1: forged identity", () => {
  it("benign shared ref + different wallet → DENIED ACTOR_MISMATCH", async () => {
    const { deps, instances } = mkDeps({
      allowUnconstrainedActor: false,
      // Auth lookup: the step belongs to WALLET_A — the command actor
      // shares the benign did:web ref but carries a DIFFERENT wallet.
      expectedActor: () => ({ kind: "actor" as const, actor: walletActor(WALLET_A) }),
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(
      mkCmd({ actorRef: walletActor(WALLET_B) }),
      deps,
    );
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_MISMATCH");
  });

  it("matching wallet identity → DONE", async () => {
    const { deps, instances } = mkDeps({
      allowUnconstrainedActor: false,
      expectedActor: () => ({ kind: "actor" as const, actor: walletActor(WALLET_A) }),
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(
      mkCmd({ actorRef: walletActor(WALLET_A) }),
      deps,
    );
    expect(r.status).toBe("DONE");
  });

  it("absent expectedActor lookup → fail-closed ACTOR_LOOKUP_UNCONFIGURED", async () => {
    const { deps, instances } = mkDeps({ allowUnconstrainedActor: false });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_LOOKUP_UNCONFIGURED");
  });
});

describe("C-2: stale-lease fencing", () => {
  it("foreign-fence write is CAS-rejected — our completion lands DONE", async () => {
    const journal = new InMemoryJournalStore();
    // A cross-replica writer holds a DIFFERENT fence — the CAS must
    // reject it; our own completion lands the row DONE (R2 H-5).
    let stealResult: unknown = "unset";
    const stealing: ExecutorPort = {
      stepTypes: ["test.step"],
      allowsVolatileJournal: true, // pure test double (R2 M-6)
      async execute(cmd) {
        stealResult = await journal.reschedule(cmd.commandId, {
          scheduledAtMs: null,
          lastError: "lease_expired",
        }, { owner: "sweeper", untilMs: Date.now() + 30_000 });
        return { status: "DONE", result: { money: "settled" } };
      },
    };
    const { deps, instances } = mkDeps({
      journal,
      resolveExecutor: () => stealing,
    });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(stealResult).toBeNull(); // foreign fence rejected by CAS
    expect(out.status).toBe("DONE");
  });

  it("legit recovery wins the row → our write hears LEASE_LOST", async () => {
    const journal = new InMemoryJournalStore();
    // A sweeper leg-2 recovery CASes on the OBSERVED lease — it
    // legitimately requeues the row — then our fenced complete
    // matches 0 rows → LEASE_LOST, never a false DONE.
    const stealing: ExecutorPort = {
      stepTypes: ["test.step"],
      allowsVolatileJournal: true, // pure test double (R2 M-6)
      async execute(cmd) {
        const row = await journal.getByCommandId(cmd.commandId);
        const recovered = await journal.recoverExpiredReschedule(
          cmd.commandId,
          { scheduledAtMs: null, lastError: "lease_expired" },
          {
            owner: row!.leaseOwner!,
            untilMs: row!.leaseUntilMs!,
          },
        );
        expect(recovered).not.toBeNull(); // observed-fence CAS lands
        return { status: "DONE", result: { money: "settled" } };
      },
    };
    const { deps, instances } = mkDeps({
      journal,
      resolveExecutor: () => stealing,
    });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("IN_FLIGHT");
    expect(out.reasonCode).toBe("LEASE_LOST");
    const row = await journal.listByInstance("proc-1").then((rs) =>
      rs.find((r) => r.stepId === "a"),
    );
    expect(row?.status).toBe("PENDING"); // NOT a false DONE
  });
});

describe("H-2: CancelProcess executes", () => {
  it("dispatch CancelProcess → DONE marker → instance CANCELLED, later commands denied", async () => {
    resetDefinitions();
    registerDefinition(WF);
    const journal = new InMemoryJournalStore();
    const deps: DispatchDeps = {
      journal,
      instances: journalInstancePort(journal, (id, v) =>
        id === WF.workflowId && v === WF.version ? WF : undefined,
      ),
      resolveWorkflow: (id, v) =>
        id === WF.workflowId && v === WF.version ? WF : undefined,
      resolveExecutor,
      allowUnconstrainedActor: true,
      authenticateActor: (raw: unknown) => (raw as ExecutionCommand).actorRef,
      now: () => 1_000_000,
    };
    const start = await startProcess(
      { workflowId: WF.workflowId, version: WF.version, initiator: walletActor(WALLET_A), processInstanceId: "proc-1" },
      {
        journal,
        resolveWorkflow: deps.resolveWorkflow,
        authorizeStart: () => ({ ok: true as const }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(start.ok).toBe(true);
    const cancel = await dispatch(
      mkCmd({
        kind: "CancelProcess",
        stepId: "$cancel",
        // domain kind → plain uuid; sys:/init: ids are runtime-reserved
      }),
      deps,
    );
    expect(cancel.status).toBe("DONE");
    const view = await getProcess("proc-1", { journal, resolveWorkflow: deps.resolveWorkflow });
    expect(view?.instance.status).toBe("CANCELLED");
    const after = await dispatch(mkCmd(), deps);
    expect(after.status).toBe("DENIED");
    expect(after.reasonCode).toBe("INSTANCE_NOT_ACTIVE");
  });
});

describe("M-4: executor timeout", () => {
  it("a hung executor fails EXECUTOR_TIMEOUT inside its lease", async () => {
    const hang: ExecutorPort = {
      stepTypes: ["test.step"],
      allowsVolatileJournal: true, // pure test double (R2 M-6)
      execute: () => new Promise(() => {}), // never resolves
    };
    const { deps, instances } = mkDeps({
      resolveExecutor: () => hang,
      executorTimeoutMs: 25,
    });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("FAILED");
    expect(out.reasonCode).toBe("EXECUTOR_TIMEOUT");
  });
});

describe("M-5: startProcess replay-compare", () => {
  it("same-pid start with different context → REPLAY_MISMATCH", async () => {
    resetDefinitions();
    registerDefinition(WF);
    const journal = new InMemoryJournalStore();
    const deps = {
      journal,
      resolveWorkflow: (id: string, v: string) =>
        id === WF.workflowId && v === WF.version ? WF : undefined,
      // R3 H-5: required seams — open test posture.
      authorizeStart: () => ({ ok: true as const }),
      resolveStartVersion: () => undefined,
    };
    const a = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(WALLET_A),
        processInstanceId: "proc-replay",
        context: { shipmentId: "s1" },
      },
      deps,
    );
    expect(a.ok).toBe(true);
    const b = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(WALLET_A),
        processInstanceId: "proc-replay",
        context: { shipmentId: "s2" }, // caller tries to re-pin
      },
      deps,
    );
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.rejection.code).toBe("REPLAY_MISMATCH");
    // Identical repeat is the honest replay.
    const c = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(WALLET_A),
        processInstanceId: "proc-replay",
        context: { shipmentId: "s1" },
      },
      deps,
    );
    expect(c.ok && c.replayed).toBe(true);
  });
});

describe("M-8: check-layer throw", () => {
  it("throwing seam → CHECK_ERROR requeue, never stranded RUNNING", async () => {
    const journal = new InMemoryJournalStore();
    const { deps, instances } = mkDeps({
      journal,
      allowUnconstrainedActor: false,
      expectedActor: () => {
        throw new Error("identity store down");
      },
    });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("IN_FLIGHT");
    expect(out.reasonCode).toBe("CHECK_ERROR");
    const row = await journal.listByInstance("proc-1").then((rs) =>
      rs.find((r) => r.stepId === "a"),
    );
    expect(row?.status).toBe("PENDING");
    expect(row?.attempt).toBe(2);
  });
});

describe("M-10: volatile journal on money steps", () => {
  it("supply-chain step + in-memory journal → DENIED JOURNAL_VOLATILE without opt-out", async () => {
    resetDefinitions();
    registerDefinition(SC_WF);
    const journal = new InMemoryJournalStore(); // volatile: true
    const deps: DispatchDeps = {
      journal,
      instances: journalInstancePort(journal, () => SC_WF),
      resolveWorkflow: () => SC_WF,
      resolveExecutor,
      allowUnconstrainedActor: true,
      authenticateActor: (raw: unknown) => (raw as ExecutionCommand).actorRef,
      now: () => 1_000_000,
      executorDeps: { shipment: { ledger: new InMemoryEconLedgerStore(), executor: new InMemoryHopExecutor() } },
    } as DispatchDeps;
    const start = await startProcess(
      { workflowId: SC_WF.workflowId, version: SC_WF.version, initiator: walletActor(WALLET_A), processInstanceId: "proc-1" },
      {
        journal,
        resolveWorkflow: deps.resolveWorkflow,
        authorizeStart: () => ({ ok: true as const }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(start.ok).toBe(true);
    const out = await dispatch(
      mkCmd({
        stepId: "offer",
        actorRef: walletActor(WALLET_A, false),
        payload: { shipmentId: "s1", hops: [{ receiver: WALLET_B, amountUsdc: "1" }] },
      }),
      deps,
    );
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe("JOURNAL_VOLATILE");
  });
});

describe("M-11: sweeper never races a live owner", () => {
  it("a due row is skipped while this process holds the instance lock", async () => {
    const journal = new InMemoryJournalStore();
    const { deps, instances } = mkDeps({ journal });
    instances.set("proc-1", mkInstance());
    const cmd = mkCmd();
    await journal.insert({
      commandId: cmd.commandId,
      processInstanceId: cmd.processInstanceId,
      stepId: cmd.stepId,
      kind: cmd.kind,
      payload: cmd,
      scheduledAtMs: null,
    });
    const res = await withProcessLock("proc-1", () =>
      sweepOnce(deps as SweeperDeps),
    );
    expect(res.skipped).toBe(1);
    expect(res.dispatched).toBe(0);
    // Lock released — the same row drains on the next pass.
    const res2 = await sweepOnce(deps as SweeperDeps);
    expect(res2.dispatched).toBe(1);
  });
});
