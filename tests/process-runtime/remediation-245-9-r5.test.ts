/**
 * SLICE-245-9 round-5 (EPIC-245): R5 remediation regressions — one
 * test per finding class from reviews/process-runtime-REVIEW-R5.md.
 *  H-1 ops retry actor is schema-valid ("ops:operator", not "ops")
 *  H-2 retryOf chain-walk — a failed retry's envelope resolves to
 *      the ROOT domain command, never the envelope itself
 *  H-3 pre-insert gate has teeth under {any} — wallet-less money
 *      denial lands zero rows
 *  H-4 seams evaluate executeAs (policy sees the re-derived command,
 *      not the RetryStep envelope)
 *  H-5 money-timeout orphan blocks a second live domain call
 *  H-6 role-bound expectedActor (accept→receiver, settle→client,
 *      offer→any, unknown→none) + authorizeStart initiator/pid
 *  M-3 CHECK_ERROR exhaustion → CANCELLED (infra, not failure)
 *  M-4 money defer loop cap → FAILED LEDGER_UNAVAILABLE
 *  M-5 markEffectBound — the row records "executor entered" mid-call
 *  M-9 forged caller on a consistent row → DENIED + row released
 *  M-7 sc: pid namespace reserved + startProcess pid shape
 *  M-12 labeled 64-hex stays readable; bare 64-hex redacts
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournalStore, InMemoryEconLedgerStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ExecutorPort,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import {
  dispatch,
  dispatchSystem,
  resumeCommand,
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import {
  parseExecutionCommand,
  systemCommandId,
} from "../../src/server/lib/process-runtime/commands.js";
import { orphanLiveUntil } from "../../src/server/lib/process-runtime/orphans.js";
import { sanitizeEcho } from "../../src/server/lib/process-runtime/text.js";
import { startProcess } from "../../src/server/lib/process-runtime/instance.js";
import { roleBoundExpectedActor } from "../../src/server/wiring/sc-actors.js";
import { buildProcessRuntimeDeps } from "../../src/server/wiring/process-runtime-deps.js";
import { createShipment } from "../../src/server/lib/econ-ledger/supply-chain/shipment.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const R1 = ("0x" + "bb".repeat(20)) as `0x${string}`;
const AGENT_A: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "a" },
  ],
};
const walletActor = (w: string): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: `eip155:${CHAIN}`, referenceType: "wallet", value: w },
  ],
});
const SYSTEM_ACTOR: ActorRef = {
  type: "SYSTEM",
  externalReferences: [
    { namespace: "ops:operator", referenceType: "id", value: "op-1" },
  ],
};

const MONEY_WF: RuntimeWorkflowDefinition = {
  workflowId: "money-wf",
  version: "1.0.0",
  domain: "supply-chain",
  steps: [
    {
      stepId: "settle",
      stepType: "supply-chain.settle",
      dependsOn: [],
      policyRefs: [],
      config: { hopIndex: 0 },
    },
  ],
};
const WF: RuntimeWorkflowDefinition = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
  ],
};

const mkInstance = (over: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id: "proc-1",
  workflowId: "money-wf",
  version: "1.0.0",
  currentSteps: ["settle"],
  status: "ACTIVE",
  context: { shipmentId: "shp-r5" },
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "settle",
  kind: "CompleteStep",
  payload: { shipmentId: "shp-r5", hopIndex: 0 },
  actorRef: walletActor(CLIENT),
  issuedAt: new Date(1_000_000).toISOString(),
  ...over,
});

const retryCmd = (
  pid: string,
  stepId: string,
  occurrence: number,
  retryOf?: string,
): ExecutionCommand => ({
  commandId: systemCommandId("RetryStep", pid, stepId, occurrence),
  processInstanceId: pid,
  stepId,
  kind: "RetryStep",
  payload: retryOf ? { retryOf } : {},
  actorRef: SYSTEM_ACTOR,
  issuedAt: new Date(1_000_000).toISOString(),
});

function mkDeps(
  over: Partial<DispatchDeps> & {
    executor?: ExecutorPort;
    workflow?: RuntimeWorkflowDefinition;
  } = {},
) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const instances = new Map<string, ProcessInstance>();
  const wf = over.workflow ?? MONEY_WF;
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) =>
      id === wf.workflowId && v === wf.version ? wf : undefined,
    resolveExecutor: () => over.executor,
    expectedActor: () => ({ kind: "any" as const, reason: "test custody" }),
    allowUnconstrainedActor: false,
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    allowVolatileJournal: true,
    runtimeChainId: CHAIN,
    now: () => 1_000_000,
    ...over,
  };
  return { deps, journal, instances };
}

/** Seed a FAILED journal row whose stored payload is the given command
 *  (production invariant: row columns === stored command). */
async function seedFailedRow(
  journal: InMemoryJournalStore,
  cmd: ExecutionCommand,
  kind = "CompleteStep",
) {
  await journal.insert({
    commandId: cmd.commandId,
    processInstanceId: "proc-1",
    stepId: cmd.stepId,
    kind,
    payload: cmd,
    status: "FAILED",
  });
  return cmd.commandId;
}

const captureExecutor = (cap: { command?: ExecutionCommand }): ExecutorPort => ({
  stepTypes: ["test.step", "supply-chain.settle"],
  allowsVolatileJournal: true,
  async execute(command) {
    cap.command = command;
    return { status: "DONE", result: { ok: 1 } };
  },
});

describe("R5 H-1: ops retry actor is schema-valid", () => {
  it("ops:operator parses; bare 'ops' namespace is refused", () => {
    const ok = parseExecutionCommand(retryCmd("proc-1", "settle", 1));
    expect(ok.ok).toBe(true);
    const bad = parseExecutionCommand({
      ...retryCmd("proc-1", "settle", 1),
      actorRef: {
        type: "SYSTEM",
        externalReferences: [
          // the R5-H-1 bug — "ops" alone fails NAMESPACE_RE and the
          // route's own retries parsed to SYSTEM_KIND_EXTERNAL denials
          { namespace: "ops", referenceType: "id", value: "op-1" },
        ],
      },
    });
    expect(bad.ok).toBe(false);
  });
});

describe("R5 H-2: retryOf chain-walk", () => {
  it("a retry targeting a FAILED retry envelope executes the ROOT command", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const root = mkCmd();
    await seedFailedRow(journal as InMemoryJournalStore, root);
    // The first retry itself failed — its envelope is a RetryStep row
    // carrying retryOf → root.
    const envelope = retryCmd("proc-1", "settle", 1, root.commandId);
    await seedFailedRow(journal as InMemoryJournalStore, envelope, "RetryStep");
    // Second retry points at the failed envelope (or implicit lastFailed).
    const r = await dispatchSystem(
      retryCmd("proc-1", "settle", 2, envelope.commandId),
      deps,
    );
    expect(r.status).toBe("DONE");
    // The ROOT domain command ran — never the system envelope.
    expect(cap.command?.commandId).toBe(root.commandId);
    expect(cap.command?.kind).toBe("CompleteStep");
    expect(cap.command?.actorRef).toEqual(walletActor(CLIENT));
  });

  it("implicit lastFailed = failed envelope → still resolves to root", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const root = mkCmd();
    await seedFailedRow(journal as InMemoryJournalStore, root);
    await seedFailedRow(
      journal as InMemoryJournalStore,
      retryCmd("proc-1", "settle", 1, root.commandId),
      "RetryStep",
    );
    const r = await dispatchSystem(retryCmd("proc-1", "settle", 2), deps);
    expect(r.status).toBe("DONE");
    expect(cap.command?.commandId).toBe(root.commandId);
  });

  it("envelope chain with a dead retryOf link → DENIED RETRY_SOURCE_MALFORMED", async () => {
    const { deps, journal, instances } = mkDeps({ executor: captureExecutor({}) });
    instances.set("proc-1", mkInstance());
    // A failed retry envelope whose retryOf names a row that doesn't
    // exist — the chain can't resolve a domain command.
    await seedFailedRow(
      journal as InMemoryJournalStore,
      retryCmd("proc-1", "settle", 1, "missing-root"),
      "RetryStep",
    );
    const r = await dispatchSystem(retryCmd("proc-1", "settle", 2), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("RETRY_SOURCE_MALFORMED");
  });
});

describe("R5 H-3: pre-insert gate teeth under {any}", () => {
  it("wallet-less actor on a money step → DENIED ACTOR_WALLET_REQUIRED, zero rows", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd({ actorRef: AGENT_A }), deps); // no wallet
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_WALLET_REQUIRED");
    expect(await journal.listByInstance("proc-1")).toHaveLength(0);
  });
});

describe("R5 H-4: seams evaluate executeAs", () => {
  it("policy seam on a retry sees the RE-DERIVED command, not the envelope", async () => {
    let seen: ExecutionCommand | undefined;
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor({}),
      policy: {
        evaluate: async (cmd) => {
          seen = cmd as ExecutionCommand;
          return { verdict: "ALLOW" as const };
        },
      },
    });
    instances.set("proc-1", mkInstance());
    const root = mkCmd();
    await seedFailedRow(journal as InMemoryJournalStore, root);
    const r = await dispatchSystem(retryCmd("proc-1", "settle", 1), deps);
    expect(r.status).toBe("DONE");
    // R5 H-4: the seam evaluated the original verified command — the
    // RetryStep envelope (SYSTEM marker, empty payload) never reaches
    // the delegation/consent/policy surface.
    expect(seen?.kind).toBe("CompleteStep");
    expect(seen?.commandId).toBe(root.commandId);
    expect(seen?.actorRef).toEqual(walletActor(CLIENT));
  });
});

describe("R5 H-5: money-timeout orphan single-flight", () => {
  it("a timed-out attempt leaves the orphan live → second dispatch DENIED, mark stands", async () => {
    const hanging: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        await new Promise((r) => setTimeout(r, 5_000));
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({
      executor: hanging,
      executorTimeoutMs: 30,
    });
    instances.set("proc-1", mkInstance());
    const first = await dispatch(mkCmd(), deps);
    expect(first.status).toBe("PENDING"); // money retry — effect unknown
    // R6 H-2: the requeued row is a PENDING sibling — a fresh command
    // can't stack another row (pre-R6 it landed one and deferred
    // in-exec). The orphan mark still stands: when the queued row
    // resumes, ORPHAN_EFFECT_LIVE defers it — assert liveness directly.
    const second = await dispatch(mkCmd(), deps);
    expect(second.status).toBe("DENIED");
    expect(second.reasonCode).toBe("STEP_IN_FLIGHT");
    // The mark is stamped on the runtime's (frozen) clock — re-marked
    // at the TIMEOUT moment so grace counts from abandonment (R6 M-5).
    const until = orphanLiveUntil("proc-1", "settle", 1_000_000);
    expect(until).not.toBeNull();
    expect(until!).toBeGreaterThan(1_000_000);
  });
});

describe("R5 H-6: role-bound expectedActor", () => {
  const seeded = async () => {
    const ledger = new InMemoryEconLedgerStore();
    await createShipment(
      { shipmentId: "shp-r5", client: CLIENT, hops: [{ receiver: R1, amountUsdc: "10" }] },
      { ledger, executor: new InMemoryHopExecutor() },
    );
    const lookup = roleBoundExpectedActor({ ledger });
    // sc: pid — the role map only binds supply-chain-bound instances.
    const instance = mkInstance({ id: "sc:shp-r5" });
    const step = MONEY_WF.steps[0];
    return { lookup, instance, step };
  };
  const walletOf = (r: unknown): string | undefined =>
    (r as { actor?: ActorRef }).actor?.externalReferences[0]?.value;

  it("settle pins the CLIENT (the payer)", async () => {
    const { lookup, instance, step } = await seeded();
    const r = await lookup(mkCmd({ stepId: "settle" }), { step, instance });
    expect((r as { kind: string }).kind).toBe("actor");
    expect(walletOf(r)).toBe(CLIENT);
  });

  it("accept pins the hop's receiver", async () => {
    const { lookup, instance } = await seeded();
    const r = await lookup(
      mkCmd({ stepId: "accept", payload: { shipmentId: "shp-r5", hopIndex: 0 } }),
      {
        step: { ...MONEY_WF.steps[0], stepId: "accept", stepType: "supply-chain.accept" },
        instance,
      },
    );
    expect(walletOf(r)).toBe(R1);
  });

  it("offer is initiator-bound (R6 H-3) — no initiator → none, initiator → actor", async () => {
    const { lookup, instance } = await seeded();
    const step = {
      ...MONEY_WF.steps[0],
      stepId: "offer",
      stepType: "supply-chain.offer",
    };
    const cmd = mkCmd({
      stepId: "offer",
      payload: { shipmentId: "shp-r5", hops: [] },
    });
    // No recorded initiator → fail-closed.
    const r0 = await lookup(cmd, { step, instance });
    expect((r0 as { kind: string }).kind).toBe("none");
    // The recorded initiator is the only allowed offer caller — a
    // stranger can no longer squat the client role (R6 H-3).
    const init = walletActor(CLIENT);
    const r1 = await lookup(cmd, {
      step,
      instance: { ...instance, initiator: init },
    });
    expect((r1 as { kind: string }).kind).toBe("actor");
    expect(
      (r1 as { actor?: { externalReferences: { value: string }[] } }).actor
        ?.externalReferences[0]?.value,
    ).toBe(CLIENT);
  });

  it("an unbound instance → none (fail-closed)", async () => {
    const { lookup, step, instance } = await seeded();
    const r = await lookup(mkCmd(), {
      step,
      instance: { ...instance, context: {} },
    });
    expect((r as { kind: string }).kind).toBe("none");
  });

  it("authorizeStart: non-supply-chain claiming sc: pid → PID_NAMESPACE_RESERVED", () => {
    const deps = buildProcessRuntimeDeps();
    const r = deps.authorizeStart!({
      workflowId: "test-wf",
      version: "1.0.0",
      processInstanceId: "sc:shp-x",
      initiator: walletActor(CLIENT),
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("PID_NAMESPACE_RESERVED");
  });

  it("authorizeStart: supply-chain initiator without a deployment wallet → refused", () => {
    const deps = buildProcessRuntimeDeps();
    const r = deps.authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-r5",
      context: { shipmentId: "shp-r5" },
      initiator: AGENT_A, // no wallet refs
      caller: AGENT_A,
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("INITIATOR_WALLET_REQUIRED");
  });
});

describe("R5 M-3/M-4: terminal semantics", () => {
  const seedAttempt = async (
    journal: InMemoryJournalStore,
    cmd: ExecutionCommand,
    attempt: number,
  ) => {
    await journal.insert({
      commandId: cmd.commandId,
      processInstanceId: cmd.processInstanceId,
      stepId: cmd.stepId,
      kind: cmd.kind,
      payload: cmd,
    });
    const lease = { owner: "seed", untilMs: 2_000_000 };
    for (let i = 1; i < attempt; i++) {
      await journal.claim(cmd.commandId, lease);
      await journal.reschedule(
        cmd.commandId,
        { incrementAttempt: true, scheduledAtMs: 1 },
        lease,
      );
    }
  };

  it("CHECK_ERROR at the retry cap → CANCELLED, never FAILED", async () => {
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor({}),
      workflow: WF,
      expectedActor: () => {
        throw new Error("seam down");
      },
    });
    instances.set("proc-1", mkInstance({ workflowId: "test-wf", version: "1.0.0", currentSteps: ["a"], context: {} }));
    const cmd = mkCmd({ stepId: "a", payload: {} });
    await seedAttempt(journal as InMemoryJournalStore, cmd, 8);
    const r = await resumeCommand(cmd, deps);
    const row = await journal.getByCommandId(cmd.commandId);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("CHECK_ERROR_MAX_ATTEMPTS");
    // R5 M-3: infra exhaustion is a refused attempt — CANCELLED so it
    // can't poison the step-state derivation as a domain failure.
    expect(row?.status).toBe("CANCELLED");
  });

  it("money defer loop at the cap → FAILED LEDGER_UNAVAILABLE", async () => {
    const deferring: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        return {
          status: "DEFERRED",
          scheduledAt: new Date(2_000_000).toISOString(),
          note: "ledger busy",
        };
      },
    };
    const { deps, journal, instances } = mkDeps({ executor: deferring });
    instances.set("proc-1", mkInstance());
    const cmd = mkCmd();
    await seedAttempt(journal as InMemoryJournalStore, cmd, 12);
    const r = await resumeCommand(cmd, deps);
    expect(r.status).toBe("FAILED");
    expect(r.reasonCode).toBe("LEDGER_UNAVAILABLE");
  });
});

describe("R5 M-5: markEffectBound", () => {
  it("the row records executor-entry BEFORE the call returns", async () => {
    const journal = new InMemoryJournalStore();
    let during: unknown;
    const observing: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute(command) {
        // Inside the domain call the row already carries the bound
        // marker — a mid-call crash still counted this attempt.
        const row = await journal.getByCommandId(command.commandId);
        during = (row?.result as { effectAttempts?: number })?.effectAttempts;
        return { status: "DONE", result: { ok: 1 } };
      },
    };
    const { deps, instances } = mkDeps({ journal, executor: observing });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DONE");
    expect(during).toBe(1); // markEffectBound landed pre-executor
  });
});

describe("R5 M-9: forged caller on a consistent row", () => {
  it("resumeCommand with mismatched args → DENIED, row released PENDING", async () => {
    const { deps, journal, instances } = mkDeps({ executor: captureExecutor({}) });
    instances.set("proc-1", mkInstance());
    const stored = mkCmd();
    await journal.insert({
      commandId: stored.commandId,
      processInstanceId: "proc-1",
      stepId: "settle",
      kind: stored.kind,
      payload: stored,
    });
    // A resume caller forges same-id args for ANOTHER step — the row
    // itself is honest, so release it (sweeper re-drives) and deny
    // the CALLER instead of poisoning the queue head (R5 M-9).
    const forged = mkCmd({ commandId: stored.commandId, stepId: "other" });
    const r = await resumeCommand(forged, deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("COMMAND_ROW_MISMATCH");
    const row = await journal.getByCommandId(stored.commandId);
    expect(row?.status).toBe("PENDING"); // released, not terminal
  });
});

describe("R5 M-7: pid binding", () => {
  it("startProcess refuses a pid that can't round-trip the schema", async () => {
    const journal = new InMemoryJournalStore();
    const r = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(CLIENT),
        processInstanceId: `sc:${"x".repeat(128)}`, // 131 chars > 128 cap
      },
      {
        journal,
        resolveWorkflow: () => WF,
        authorizeStart: () => ({ ok: true as const }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(r.ok).toBe(false);
  });
});

describe("R5 M-12: label-aware 64-hex", () => {
  const HASH = "0x" + "ab".repeat(32);
  it("a labeled tx hash stays readable; a bare 64-hex redacts", () => {
    expect(sanitizeEcho(`settled tx ${HASH}`)).toContain(HASH);
    expect(sanitizeEcho(`txHash=${HASH}`)).toContain(HASH);
    expect(sanitizeEcho(`leaked ${HASH} blob`)).toBe("leaked [hex] blob");
  });
});
