import { describe, expect, it } from "vitest";
import {
  InMemoryEconLedgerStore,
  InMemoryJournalStore,
} from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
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
  resolveExecutor,
} from "../../src/server/lib/process-runtime/executors.js";
import "../../src/server/lib/process-runtime/steps/index.js";
import {
  supplyChainExecutorAdapter,
  SC_ACTOR_UNRESOLVED,
  SC_EXECUTOR_UNCONFIGURED,
  SC_INVALID_PAYLOAD,
  SC_ORDER_GUARD,
} from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { shipmentState } from "../../src/server/lib/econ-ledger/supply-chain/shipment.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import { SUPPLY_CHAIN_V1 } from "../../src/server/lib/process-runtime/workflows/supply-chain.v1.js";
import type { GatePort } from "../../src/server/lib/process-runtime/ports.js";

const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const R1 = ("0x" + "bb".repeat(20)) as `0x${string}`;

/** ActorRef carrying the caller's onchain identity (adapter contract). */
const actorOf = (addr: `0x${string}`): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "eip155:5042002", referenceType: "wallet", value: addr },
  ],
});

let T = 1_000_000;
const SHIPMENT = "shp-adapter-1";

function mkCmd(over: Partial<ExecutionCommand> = {}): ExecutionCommand {
  return {
    commandId: randomUUID(),
    processInstanceId: "proc-1",
    stepId: "offer",
    kind: "CompleteStep",
    payload: {},
    actorRef: actorOf(CLIENT),
    issuedAt: new Date(T).toISOString(),
    ...over,
  };
}

const releaseGate: GatePort = {
  async evaluate() {
    return { verdict: "RELEASE" };
  },
};

function mkDeps(over: Record<string, unknown> = {}) {
  const journal = new InMemoryJournalStore();
  const ledger = new InMemoryEconLedgerStore();
  const executor = new InMemoryHopExecutor();
  const wf = SUPPLY_CHAIN_V1;
  const resolveWorkflow = (
    id: string,
    v: string,
  ): RuntimeWorkflowDefinition | undefined =>
    id === wf.workflowId && v === wf.version ? wf : undefined;
  const deps = {
    journal,
    instances: journalInstancePort(journal, resolveWorkflow),
    resolveWorkflow,
    resolveExecutor,
    now: () => T,
    // Multi-actor custody (R3 H-1): {any} = unconstrained but still
    // wallet-bound on money steps (sets matchedWallet for the actor).
    // R4 M-10: {any} requires a documented reason.
    expectedActor: () => ({ kind: "any" as const, reason: "multi-actor custody test" }),
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw: unknown) =>
      (raw as { actorRef: ActorRef }).actorRef,
    allowVolatileJournal: true, // M-10 opt-out: test journal is in-memory
    // R3 M-9: executors see only this record (+ kernel fields).
    executorDeps: {
      shipment: { ledger, executor },
      gatePort: releaseGate,
    },
    // R3 H-5: required startProcess seams — open test posture.
    authorizeStart: () => ({ ok: true as const }),
    resolveStartVersion: () => undefined,
    ...over,
  } as unknown as SweeperDeps & ProcessRuntimeDeps;
  return { deps, journal, ledger, executor };
}

async function boot(deps: SweeperDeps & ProcessRuntimeDeps) {
  const r = await startProcess(
    {
      workflowId: SUPPLY_CHAIN_V1.workflowId,
      version: SUPPLY_CHAIN_V1.version,
      initiator: actorOf(CLIENT),
      processInstanceId: "proc-1",
      // R4 H-4: supply-chain steps require the bound shipment.
      context: { shipmentId: SHIPMENT },
    },
    deps,
  );
  expect(r.ok).toBe(true);
}

/** Direct adapter calls bypass the kernel — carry the bound
 *  instance explicitly (R4 H-4: boundShipmentId reads
 *  ctx.instance.context.shipmentId). */
const boundInstance = {
  id: "proc-1",
  workflowId: SUPPLY_CHAIN_V1.workflowId,
  version: SUPPLY_CHAIN_V1.version,
  currentSteps: [],
  status: "ACTIVE" as const,
  context: { shipmentId: SHIPMENT },
};

registerExecutor(supplyChainExecutorAdapter);

const OFFER = {
  shipmentId: SHIPMENT,
  // client is the caller's eip155 identity — never a payload field (H-6).
  hops: [{ receiver: R1, amountUsdc: "10" }],
};

describe("SupplyChainExecutorAdapter (245-7)", () => {
  it("full 1-hop lifecycle through real dispatch → ledger events land in order", async () => {
    T = 1_000_000;
    const { deps, ledger } = mkDeps();
    await boot(deps);

    const offer = await dispatch(mkCmd({ stepId: "offer", payload: OFFER }), deps);
    expect(offer.status).toBe("DONE");
    expect((offer.result as { jobs?: unknown[] }).jobs).toHaveLength(1);

    const accept = await dispatch(
      mkCmd({
        stepId: "accept",
        actorRef: actorOf(R1),
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "offer-1" },
      }),
      deps,
    );
    expect(accept.status).toBe("DONE");

    const handoff = await dispatch(
      mkCmd({
        stepId: "handoff",
        actorRef: actorOf(CLIENT),
        payload: {
          shipmentId: SHIPMENT,
          hopIndex: 0,
          proofOfDelivery: "pod-1",
        },
      }),
      deps,
    );
    expect(handoff.status).toBe("DONE");

    const gate = await dispatch(mkCmd({ stepId: "gate" }), deps);
    expect(gate.status).toBe("DONE");

    const settle = await dispatch(
      mkCmd({
        stepId: "settle",
        actorRef: actorOf(CLIENT),
        payload: { shipmentId: SHIPMENT, hopIndex: 0, rail: "escrow" },
      }),
      deps,
    );
    expect(settle.status).toBe("DONE");

    const verify = await dispatch(
      mkCmd({
        stepId: "verify",
        actorRef: actorOf(CLIENT), // last hop evaluator = client
        payload: {
          shipmentId: SHIPMENT,
          hopIndex: 0,
          outcome: "pass",
          score: 1,
        },
      }),
      deps,
    );
    expect(verify.status).toBe("DONE");

    const state = await shipmentState(ledger, SHIPMENT, { light: true });
    expect(state.events.map((e) => e.kind)).toEqual([
      "work_offer",
      "work_accept",
      "handoff",
      "pay",
      "verify",
    ]);
    const view = await getProcess("proc-1", deps);
    expect(view?.instance.status).toBe("COMPLETED");
  });

  it("accept by the wrong 0x actor → DENIED SC_ORDER_GUARD, reason journalled", async () => {
    const { deps, journal } = mkDeps();
    await boot(deps);
    await dispatch(mkCmd({ stepId: "offer", payload: OFFER }), deps);
    const bad = mkCmd({
      stepId: "accept",
      actorRef: actorOf(CLIENT), // client is not the hop receiver
      payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
    });
    const out = await dispatch(bad, deps);
    // R2 H-4: a domain-guard refusal is REJECTED → the denial leg —
    // the step stays open for a corrected retry, the row CANCELLED.
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe(SC_ORDER_GUARD);
    const row = await journal.getByCommandId(bad.commandId);
    expect(row?.status).toBe("CANCELLED");
    expect(row?.lastError).toMatch(/≠ plan receiver/);
  });

  it("settle without executor → FAILED SC_EXECUTOR_UNCONFIGURED", async () => {
    // Adapter-level error path — direct execute (dispatch would deny
    // earlier: a non-current step never reaches the executor).
    const ledger = new InMemoryEconLedgerStore();
    const out = await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "settle",
        payload: { shipmentId: SHIPMENT, hopIndex: 0 },
      }),
      {
        now: () => T,
        deps: { shipment: { ledger } },
        // R3 H-4: boundary requires the kernel-matched wallet (no
        // actorRef fallback) — supply it to reach the executor check.
        matchedWallet: { namespace: "eip155:5042002", value: CLIENT },
        step: { stepId: "settle", stepType: "supply-chain.settle", dependsOn: [], policyRefs: [] },
        instance: boundInstance,
      },
    );
    expect(out.status).toBe("FAILED");
    expect((out as { reasonCode?: string }).reasonCode).toBe(SC_EXECUTOR_UNCONFIGURED);
  });

  it("actorRef without a 0x reference → REJECTED SC_ACTOR_UNRESOLVED", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const out = await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "accept",
        actorRef: {
          type: "AI_AGENT",
          externalReferences: [
            { namespace: "sc:actors", referenceType: "id", value: "r1" },
          ],
        },
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
      }),
      {
        now: () => T,
        deps: { shipment: { ledger, executor: new InMemoryHopExecutor() } },
        step: { stepId: "accept", stepType: "supply-chain.accept", dependsOn: [], policyRefs: [] },
        instance: boundInstance,
      },
    );
    expect(out.status).toBe("REJECTED");
    expect((out as { reasonCode?: string }).reasonCode).toBe(SC_ACTOR_UNRESOLVED);
  });

  it("invalid payload → REJECTED SC_INVALID_PAYLOAD (bounded)", async () => {
    const { deps } = mkDeps();
    await boot(deps);
    const out = await dispatch(
      mkCmd({ stepId: "offer", payload: { shipmentId: SHIPMENT } }),
      deps,
    );
    // Executor REJECTED surfaces as a DENIED outcome — a refusal leg,
    // journalled CANCELLED (245-9 audit H-3), never a FAILED mark.
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe(SC_INVALID_PAYLOAD);
  });

  it("seqFor parity: replayed + duplicate-accept never double the ledger event", async () => {
    const { deps, ledger } = mkDeps();
    await boot(deps);
    await dispatch(mkCmd({ stepId: "offer", payload: OFFER }), deps);
    const acceptCmd = mkCmd({
      stepId: "accept",
      actorRef: actorOf(R1),
      payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
    });
    await dispatch(acceptCmd, deps);
    // Layer 1 — same commandId → journal replay, domain never re-entered.
    const replayed = await dispatch(acceptCmd, deps);
    expect(replayed.replayed).toBe(true);
    // Layer 2 — a NEW command on a DONE step → kernel STEP_ALREADY_DONE.
    const dup = await dispatch(
      mkCmd({
        stepId: "accept",
        actorRef: actorOf(R1),
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
      }),
      deps,
    );
    expect(dup.status).toBe("DENIED");
    expect(dup.reasonCode).toBe("STEP_ALREADY_DONE");
    // Layer 3 — a zombie-lease retry re-entering the DOMAIN directly:
    // R2 H-2 reconcile-first sees the work_accept seq already
    // committed → DONE without re-calling domain (the ledger's own
    // seqFor guard is the deeper backstop).
    const domainRetry = await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "accept",
        actorRef: actorOf(R1),
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
      }),
      {
        now: () => T,
        deps: { shipment: { ledger, executor: new InMemoryHopExecutor() } },
        // R3 H-4/M-4: attribution compares the committed event's actor
        // against the kernel-matched wallet — R1 accepted, so R1's
        // wallet is the identity that must own the work_accept event.
        matchedWallet: { namespace: "eip155:5042002", value: R1 },
        step: {
          stepId: "accept",
          stepType: "supply-chain.accept",
          dependsOn: [],
          policyRefs: [],
          config: { hopIndex: 0 },
        },
        instance: boundInstance,
      },
    );
    expect(domainRetry.status).toBe("DONE");
    expect((domainRetry as { result?: { reconciled?: boolean } }).result?.reconciled).toBe(true);
    const state = await shipmentState(ledger, SHIPMENT, { light: true });
    expect(state.events.filter((e) => e.kind === "work_accept")).toHaveLength(1);
  });

  it("registry resolves supply-chain.* once registered", () => {
    expect(resolveExecutor("supply-chain.offer")).toBe(supplyChainExecutorAdapter);
    expect(resolveExecutor("supply-chain.verify")).toBe(supplyChainExecutorAdapter);
  });

  it("settle retry after lease crash: domain idempotent leg, sweep re-drives", async () => {
    T = 1_000_000;
    const { deps, journal } = mkDeps();
    await boot(deps);
    await dispatch(mkCmd({ stepId: "offer", payload: OFFER }), deps);
    await dispatch(
      mkCmd({
        stepId: "accept",
        actorRef: actorOf(R1),
        payload: { shipmentId: SHIPMENT, hopIndex: 0, offerRef: "o" },
      }),
      deps,
    );
    await dispatch(
      mkCmd({
        stepId: "handoff",
        actorRef: actorOf(CLIENT),
        payload: { shipmentId: SHIPMENT, hopIndex: 0 },
      }),
      deps,
    );
    await dispatch(mkCmd({ stepId: "gate" }), deps);
    const settleCmd = mkCmd({
      stepId: "settle",
      actorRef: actorOf(CLIENT),
      payload: { shipmentId: SHIPMENT, hopIndex: 0 },
    });
    // Crash emulation: insert + claim with an already-expired lease —
    // the row is a RUNNING zombie (ledger may or may not have the pay).
    await journal.insert({
      commandId: settleCmd.commandId,
      processInstanceId: settleCmd.processInstanceId,
      stepId: settleCmd.stepId,
      kind: settleCmd.kind,
      payload: settleCmd,
    });
    await journal.claim(settleCmd.commandId, { owner: "dead", untilMs: T - 1 });
    const res = await sweepOnce(deps);
    expect(res.recovered).toBe(1); // rescheduled, not executed
    T += 6_000; // past backoff
    await sweepOnce(deps);
    const row = await journal.getByCommandId(settleCmd.commandId);
    expect(row?.status).toBe("DONE");
    // R3 M-9: domain seam now lives under executorDeps (curated record).
    const state = await shipmentState(
      (deps as unknown as { executorDeps: { shipment: { ledger: InMemoryEconLedgerStore } } })
        .executorDeps.shipment.ledger,
      SHIPMENT,
      { light: true },
    );
    expect(state.events.filter((e) => e.kind === "pay")).toHaveLength(1);
  });
});
