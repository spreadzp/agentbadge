/**
 * SLICE-245-9 round-3 (EPIC-245): R3 remediation regressions — one
 * test per finding class from reviews/process-runtime-REVIEW-R3.md.
 *  H-1 own-row masking (FAILED stays latest-terminal vs own RUNNING)
 *  H-2 money retry cap (attempt ≥ cap → NEEDS_RECONCILE, no requeue)
 *  H-3 history window (full window → HISTORY_TRUNCATED; init row is a
 *      point lookup so getProcess survives the tail window)
 *  H-4 wallet binding (matchedWallet-only — no actorRef fallback)
 *  H-5 required seams (authorizeStart deny; authenticateActor output
 *      re-validated)
 *  M-4 reconcile attribution (foreign commit → SC_EFFECT_FOREIGN)
 *  M-7 per-step allowedKinds (AcceptHandoff can't drive settle)
 *  M-8 sanitizer classes (Basic/PEM/API-token redaction)
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import {
  dispatch,
  resumeCommand,
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import {
  getProcess,
  startProcess,
  HISTORY_READ_LIMIT,
  PROCESS_HISTORY_CAP,
} from "../../src/server/lib/process-runtime/instance.js";
import {
  supplyChainExecutorAdapter,
  SC_ACTOR_UNRESOLVED,
  SC_EFFECT_FOREIGN,
} from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { InMemoryEconLedgerStore } from "@agentbadge/database";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import { SUPPLY_CHAIN_V1 } from "../../src/server/lib/process-runtime/workflows/supply-chain.v1.js";
import { sanitizeEcho } from "../../src/server/lib/process-runtime/text.js";
import type { ExecutorPort } from "../../src/server/lib/process-runtime/ports.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const R1 = ("0x" + "bb".repeat(20)) as `0x${string}`;
const R2 = ("0x" + "cc".repeat(20)) as `0x${string}`;
const SHIPMENT = "shp-r3-1";

const walletActor = (w: string, chain = CHAIN): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: `eip155:${chain}`, referenceType: "wallet", value: w },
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
  actorRef: walletActor(CLIENT),
  issuedAt: new Date(1_000_000).toISOString(),
  ...over,
});

function mkDeps(
  over: Partial<DispatchDeps> & {
    executor?: ExecutorPort;
    workflow?: RuntimeWorkflowDefinition;
  } = {},
) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const instances = new Map<string, ProcessInstance>();
  const wf = over.workflow ?? WF;
  const executor = over.executor;
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) =>
      id === wf.workflowId && v === wf.version ? wf : undefined,
    resolveExecutor: () => executor,
    allowUnconstrainedActor: true,
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    allowVolatileJournal: true,
    runtimeChainId: CHAIN,
    now: () => 1_000_000,
    ...over,
  };
  return { deps, journal, instances };
}

const okExecutor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true,
  async execute() {
    return { status: "DONE", result: { ok: 1 } };
  },
};

/** Seed a terminal journal row straight into the store. */
async function seedRow(
  journal: InMemoryJournalStore,
  over: {
    processInstanceId?: string;
    stepId?: string;
    status: "DONE" | "FAILED" | "CANCELLED";
    attempt?: number;
    kind?: string;
  },
) {
  const cmd = mkCmd({
    stepId: over.stepId,
    kind: (over.kind ?? "CompleteStep") as ExecutionCommand["kind"],
  });
  await journal.insert({
    commandId: cmd.commandId,
    processInstanceId: over.processInstanceId ?? cmd.processInstanceId,
    stepId: cmd.stepId,
    kind: cmd.kind,
    payload: cmd,
    status: over.status,
    attempt: over.attempt,
  });
  return cmd;
}

describe("R3 H-1: own-row masking", () => {
  it("FAILED stays the step's latest terminal — a fresh commandId is denied STEP_FAILED, not re-entered", async () => {
    const { deps, instances } = mkDeps({ executor: okExecutor });
    instances.set("proc-1", mkInstance());
    await seedRow(deps.journal as InMemoryJournalStore, {
      stepId: "a",
      status: "FAILED",
    });
    // dispatch() inserts + claims its own RUNNING row BEFORE checks —
    // that own row must not shadow the FAILED terminal (the R3 H-1
    // regression: claim→RUNNING made latestByStep see itself).
    const r = await dispatch(mkCmd({ stepId: "a" }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_FAILED");
  });

  it("DONE supersedes a prior FAILED row — denied STEP_ALREADY_DONE", async () => {
    const { deps, instances } = mkDeps({ executor: okExecutor });
    instances.set("proc-1", mkInstance());
    await seedRow(deps.journal as InMemoryJournalStore, {
      stepId: "a",
      status: "FAILED",
    });
    await seedRow(deps.journal as InMemoryJournalStore, {
      stepId: "a",
      status: "DONE",
    });
    const r = await dispatch(mkCmd({ stepId: "a" }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_ALREADY_DONE");
  });
});

describe("R3 H-2: money retry cap", () => {
  const malformedExecutor = (calls: { n: number }): ExecutorPort => ({
    stepTypes: ["supply-chain.settle"],
    allowsVolatileJournal: true,
    async execute() {
      calls.n += 1;
      return {} as never; // malformed — money retry path
    },
  });

  // The cap counts EFFECT attempts (R4 M-1) — carried in
  // result.effectAttempts, bumped only by executor-bound requeues.
  // Seed it the honest way: claim + reschedule cycles, the same
  // mechanism the retry path uses.
  const seedMoneyRow = async (
    journal: InMemoryJournalStore,
    effectAttempts: number,
  ) => {
    const cmd = mkCmd({ stepId: "settle" });
    await journal.insert({
      commandId: cmd.commandId,
      processInstanceId: cmd.processInstanceId,
      stepId: cmd.stepId,
      kind: cmd.kind,
      payload: cmd,
    });
    for (let i = 0; i < effectAttempts; i += 1) {
      const fence = { owner: `seed:${i}`, untilMs: 999_999 };
      await journal.claim(cmd.commandId, fence);
      await journal.reschedule(
        cmd.commandId,
        { incrementEffectAttempt: true },
        fence,
      );
    }
    return cmd;
  };

  it("effect attempts at cap−1 + unknown outcome → FAILED NEEDS_RECONCILE (no requeue)", async () => {
    const calls = { n: 0 };
    const { deps, journal, instances } = mkDeps({
      executor: malformedExecutor(calls),
      workflow: MONEY_WF,
    });
    instances.set("proc-1", mkInstance({ workflowId: "money-wf", currentSteps: ["settle"] }));
    // 4 unknown attempts already burned — the 5th lands the cap.
    const cmd = await seedMoneyRow(journal as InMemoryJournalStore, 4);
    const r = await resumeCommand(cmd, deps);
    expect(calls.n).toBe(1); // executor ran once, then the cap landed
    expect(r.status).toBe("FAILED");
    expect(r.reasonCode).toBe("NEEDS_RECONCILE");
    const row = await journal.getByCommandId(cmd.commandId);
    expect(row?.status).toBe("FAILED"); // terminal — no PENDING requeue
  });

  it("effect attempts at cap → NEEDS_RECONCILE before the executor runs", async () => {
    const calls = { n: 0 };
    const { deps, journal, instances } = mkDeps({
      executor: malformedExecutor(calls),
      workflow: MONEY_WF,
    });
    instances.set("proc-1", mkInstance({ workflowId: "money-wf", currentSteps: ["settle"] }));
    const cmd = await seedMoneyRow(journal as InMemoryJournalStore, 5);
    const r = await resumeCommand(cmd, deps);
    expect(calls.n).toBe(0); // the cap guard precedes the domain call
    expect(r.status).toBe("FAILED");
    expect(r.reasonCode).toBe("NEEDS_RECONCILE");
  });
});

describe("R3 H-3: history window", () => {
  it("a full window denies HISTORY_TRUNCATED — partial state is never evaluated", async () => {
    const { deps, journal, instances } = mkDeps({ executor: okExecutor });
    instances.set("proc-1", mkInstance());
    // Cap+inserted rows → the bounded read returns a FULL window.
    for (let i = 0; i < PROCESS_HISTORY_CAP + 2; i += 1) {
      await journal.insert({
        commandId: randomUUID(),
        processInstanceId: "proc-1",
        stepId: `fill-${i}`,
        kind: "CompleteStep",
        payload: { i },
        status: "DONE",
      });
    }
    const r = await dispatch(mkCmd({ stepId: "a" }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("HISTORY_TRUNCATED");
  });

  it("getProcess resolves past the tail window — init row is a point lookup", async () => {
    const journal = new InMemoryJournalStore();
    const deps = {
      journal,
      resolveWorkflow: (id: string, v: string) =>
        id === WF.workflowId && v === WF.version ? WF : undefined,
      authorizeStart: () => ({ ok: true as const }),
      resolveStartVersion: () => undefined,
    };
    const started = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(CLIENT),
        processInstanceId: "proc-tall",
      },
      deps,
    );
    expect(started.ok).toBe(true);
    // Push the init row out of the newest-first history window.
    for (let i = 0; i < HISTORY_READ_LIMIT + 10; i += 1) {
      await journal.insert({
        commandId: randomUUID(),
        processInstanceId: "proc-tall",
        stepId: `fill-${i}`,
        kind: "CompleteStep",
        payload: { i },
        status: "DONE",
      });
    }
    const view = await getProcess("proc-tall", deps);
    expect(view).not.toBeNull(); // init fell out of the window — the lookup still finds it
    expect(view?.instance.id).toBe("proc-tall");
    expect(view?.instance.workflowId).toBe("test-wf");
  });
});

describe("R3 H-4: wallet binding", () => {
  it("no matchedWallet → SC_ACTOR_UNRESOLVED (no actorRef fallback)", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const out = await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "accept",
        actorRef: walletActor(R1), // wallet present in the ref — still refused
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
      }),
      {
        now: () => 1_000_000,
        deps: { shipment: { ledger, executor: new InMemoryHopExecutor() } },
        step: {
          stepId: "accept",
          stepType: "supply-chain.accept",
          dependsOn: [],
          policyRefs: [],
          config: { hopIndex: 0 },
        },
      },
    );
    expect(out.status).toBe("REJECTED");
    expect((out as { reasonCode?: string }).reasonCode).toBe(SC_ACTOR_UNRESOLVED);
  });
});

describe("R3 H-5: required seams", () => {
  it("authorizeStart deny → startProcess refused, no init row", async () => {
    const journal = new InMemoryJournalStore();
    const r = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: walletActor(CLIENT),
        processInstanceId: "proc-denied",
      },
      {
        journal,
        resolveWorkflow: () => WF,
        authorizeStart: () => ({
          ok: false as const,
          code: "START_DENIED",
          message: "initiator is not the authenticated caller",
        }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rejection.code).toBe("START_DENIED");
    expect(await journal.getByCommandId("init:proc-denied")).toBeNull();
  });

  it("malformed authenticateActor output → DENIED ACTOR_UNAUTHENTICATED", async () => {
    const { deps, instances } = mkDeps({
      executor: okExecutor,
      // A buggy seam returning garbage must not reach the journal.
      authenticateActor: () => ({ bogus: true }) as unknown as ActorRef,
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_UNAUTHENTICATED");
  });
});

describe("R3 M-4: reconcile attribution", () => {
  const acceptStep = {
    stepId: "accept",
    stepType: "supply-chain.accept" as const,
    dependsOn: [],
    policyRefs: [],
    config: { hopIndex: 0 },
  };
  const acceptCmd = (actor: string): ExecutionCommand =>
    mkCmd({
      stepId: "accept",
      actorRef: walletActor(actor),
      payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
    });
  // R4 H-4: supply-chain steps require an instance bound to the
  // shipment — direct adapter calls carry it in ctx.instance.context.
  const boundInstance = {
    id: "proc-r3-sc",
    workflowId: "supply-chain",
    version: "1.0.0",
    currentSteps: [],
    status: "ACTIVE" as const,
    context: { shipmentId: SHIPMENT },
  };
  const ctxFor = (wallet: `0x${string}`, ledger: InMemoryEconLedgerStore) => ({
    now: () => 1_000_000,
    deps: { shipment: { ledger, executor: new InMemoryHopExecutor() } },
    matchedWallet: { namespace: `eip155:${CHAIN}`, value: wallet },
    step: acceptStep,
    instance: boundInstance,
  });

  it("work_accept committed by another actor → REJECTED SC_EFFECT_FOREIGN", async () => {
    const ledger = new InMemoryEconLedgerStore();
    // Offer the shipment (as client) then accept it (as R1).
    await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "offer",
        payload: {
          shipmentId: SHIPMENT,
          hops: [{ receiver: R1, amountUsdc: "10" }],
        },
      }),
      {
        now: () => 1_000_000,
        deps: { shipment: { ledger, executor: new InMemoryHopExecutor() } },
        matchedWallet: { namespace: `eip155:${CHAIN}`, value: CLIENT },
        step: {
          stepId: "offer",
          stepType: "supply-chain.offer",
          dependsOn: [],
          policyRefs: [],
          config: {},
        },
        instance: boundInstance,
      },
    );
    const accepted = await supplyChainExecutorAdapter.execute(
      acceptCmd(R1),
      ctxFor(R1, ledger),
    );
    expect(accepted.status).toBe("DONE");
    // A zombie retry wearing R2's identity: the committed work_accept
    // is attributed to R1 — foreign ground truth, never our DONE.
    const foreign = await supplyChainExecutorAdapter.execute(
      acceptCmd(R2),
      ctxFor(R2, ledger),
    );
    expect(foreign.status).toBe("REJECTED");
    expect((foreign as { reasonCode?: string }).reasonCode).toBe(SC_EFFECT_FOREIGN);
  });
});

describe("R3 M-7: per-step allowedKinds", () => {
  it("AcceptHandoff on a CompleteStep-only settle step → KIND_NOT_ALLOWED", async () => {
    const { deps, instances } = mkDeps({
      executor: okExecutor,
      workflow: SUPPLY_CHAIN_V1,
    });
    instances.set(
      "proc-1",
      mkInstance({
        workflowId: SUPPLY_CHAIN_V1.workflowId,
        version: SUPPLY_CHAIN_V1.version,
        currentSteps: ["settle"],
      }),
    );
    const r = await dispatch(
      mkCmd({ stepId: "settle", kind: "AcceptHandoff" }),
      deps,
    );
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("KIND_NOT_ALLOWED");
  });
});

describe("R3 M-8: sanitizer classes", () => {
  it("Basic auth / PEM armour / API-token prefixes are redacted", () => {
    expect(sanitizeEcho("auth: Basic dXNlcjpwYXNzMTIz")).toBe(
      "auth: Basic [redacted]",
    );
    expect(sanitizeEcho("-----BEGIN PRIVATE KEY-----")).toBe("[pem]"); // secret-scan:allow — regex fixture, not a key
    expect(sanitizeEcho("token sk_live_abcdefghijklmnopqrstuvwxyz")).toBe(
      "token [token]",
    );
    expect(sanitizeEcho("aws AKIAIOSFODNN7EXAMPLE failed")).toBe(
      "aws [token] failed",
    );
  });
});
