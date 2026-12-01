/**
 * SLICE-245-9 R8 regression tests (EPIC-245): R8 audit findings —
 * lock starvation via ownership-under-lock, settled-vs-ledger
 * classification, shipment-id casing, stale-instance denial,
 * empty-plan caching, terminal-instance route gate, authorizeStart
 * type/ref gaps.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  InMemoryEconLedgerStore,
  InMemoryJournalStore,
} from "@agentbadge/database";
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
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import { retryStepHandler } from "../../src/server/routes/ops/process-retry.js";
import { roleBoundExpectedActor } from "../../src/server/wiring/sc-actors.js";
import { buildProcessRuntimeDeps } from "../../src/server/wiring/process-runtime-deps.js";
import { registerDefinition } from "../../src/server/lib/process-runtime/workflows/registry.js";
import { createShipment } from "../../src/server/lib/econ-ledger/supply-chain/shipment.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import { supplyChainExecutorAdapter } from "../../src/server/lib/process-runtime/adapters/supply-chain.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const STRANGER = ("0x" + "dd".repeat(20)) as `0x${string}`;
const T0 = 1_000_000;

const walletActor = (w: string): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: `eip155:${CHAIN}`, referenceType: "wallet", value: w },
  ],
});

const ROUTE_WF: RuntimeWorkflowDefinition = {
  workflowId: "route-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    {
      stepId: "settle",
      stepType: "test.step",
      dependsOn: [],
      policyRefs: [],
      config: {},
    },
  ],
};
registerDefinition(ROUTE_WF);

const mkInstance = (over: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id: "proc-1",
  workflowId: "route-wf",
  version: "1.0.0",
  currentSteps: ["settle"],
  status: "ACTIVE",
  context: {},
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "settle",
  kind: "CompleteStep",
  payload: { ok: 1 },
  actorRef: walletActor(CLIENT),
  issuedAt: new Date(T0).toISOString(),
  ...over,
});

const doneExecutor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true,
  async execute() {
    return { status: "DONE", result: { ok: 1 } };
  },
};

function mkDeps(
  over: Partial<DispatchDeps> & {
    executor?: ExecutorPort;
    expectedActor?: DispatchDeps["expectedActor"];
  } = {},
) {
  const journal = (over.journal ??
    new InMemoryJournalStore()) as InMemoryJournalStore;
  const instances = new Map<string, ProcessInstance>();
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) =>
      id === ROUTE_WF.workflowId && v === ROUTE_WF.version ? ROUTE_WF : undefined,
    resolveExecutor: () => over.executor ?? doneExecutor,
    expectedActor:
      over.expectedActor ??
      (() => ({ kind: "any" as const, reason: "test" })),
    allowUnconstrainedActor: false,
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    allowVolatileJournal: true,
    runtimeChainId: CHAIN,
    now: () => T0,
    ...over,
  };
  return { deps, journal, instances };
}

// ── R8 M-1: ownership denials never take the pid lock ───────────────
describe("R8 M-1: gate split — ownership outside, concurrency legs locked", () => {
  it("a stranger flood is denied WITHOUT reading history under the lock", async () => {
    const journal = new InMemoryJournalStore();
    let historyReads = 0;
    const countingJournal = new Proxy(journal, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        if (p === "listByInstance") {
          return async (...a: unknown[]) => {
            historyReads++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        }
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const { deps, instances } = mkDeps({
      journal: countingJournal as InMemoryJournalStore,
      expectedActor: async (_cmd) => ({ kind: "none" as const }),
    });
    instances.set("proc-1", mkInstance());
    const results = await Promise.all(
      Array.from({ length: 10 }, () => dispatch(mkCmd(), deps)),
    );
    // Every stranger denied on ownership — and NONE read history:
    // the locked phase (the only history reader) never ran.
    expect(results.every((r) => r.status === "DENIED")).toBe(true);
    expect(historyReads).toBe(0);
  });

  it("a legit command passes outside, lands one row via the locked phase", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("DONE");
    const rows = await journal.listByInstance("proc-1", { limit: 10 });
    expect(rows.filter((h) => h.stepId === "settle").length).toBe(1);
  });
});

// ── R8 Low-1: the locked phase sees the FRESH projection ────────────
describe("R8 Low-1: stale instance projection can't falsely deny", () => {
  it("an accept queued behind a completing sibling is admitted", async () => {
    const wf: RuntimeWorkflowDefinition = {
      workflowId: "wf-pipe",
      version: "1.0.0",
      domain: "test",
      steps: [
        {
          stepId: "offer",
          stepType: "test.step",
          dependsOn: [],
          policyRefs: [],
          config: {},
        },
        {
          stepId: "accept",
          stepType: "test.step",
          dependsOn: ["offer"],
          policyRefs: [],
          config: {},
        },
      ],
    };
    // Stale projection (pre-offer-completion): currentSteps lacks
    // "accept". The locked-phase re-read MUST use the fresh one.
    const stale = mkInstance({
      workflowId: "wf-pipe",
      currentSteps: ["offer"],
    });
    const fresh = mkInstance({
      workflowId: "wf-pipe",
      currentSteps: ["accept"],
    });
    let calls = 0;
    const { deps, journal } = mkDeps();
    deps.instances = {
      get: async () => (++calls === 1 ? stale : fresh),
    };
    deps.resolveWorkflow = (id, v) =>
      id === wf.workflowId && v === wf.version ? wf : undefined;
    // offer already DONE in history so accept's dependsOn satisfies.
    await journal.insert({
      commandId: "c-offer",
      processInstanceId: "proc-1",
      stepId: "offer",
      kind: "CompleteStep",
      payload: {},
      status: "DONE",
    });
    const accept = mkCmd({ stepId: "accept", kind: "CompleteStep" });
    const out = await dispatch(accept, deps);
    expect(out.status).toBe("DONE");
    const rows = await journal.listByInstance("proc-1", { limit: 10 });
    expect(rows.some((h) => h.commandId === accept.commandId)).toBe(true);
  });
});

// ── R8 M-2: post-effect ledger failure → FAILED + needsReconcile ────
describe("R8 M-2: settled-onchain-but-ledger-failed is a retryable FAILED", () => {
  it("adapter maps ShipmentLedgerAppendError → SC_LEDGER_APPEND_FAILED", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const executor = new InMemoryHopExecutor();
    const { acceptShipment, handoffHop } = await import(
      "../../src/server/lib/econ-ledger/supply-chain/shipment.js"
    );
    await createShipment(
      {
        shipmentId: "shp-m2",
        client: CLIENT,
        hops: [{ receiver: STRANGER, amountUsdc: "10" }],
      },
      { ledger, executor },
    );
    // Drive the hop to handed_off (settle requires ≥ handed_off).
    await acceptShipment("shp-m2", 0, "shp-m2", STRANGER, {
      ledger,
      executor,
    });
    await handoffHop(
      "shp-m2",
      0,
      { proofOfDelivery: "pod-0" },
      CLIENT,
      STRANGER,
      { ledger, executor },
    );
    // Now the settle leg: executor.settle succeeds, the ledger append
    // throws → settle.ts wraps it in ShipmentLedgerAppendError.
    const sabotaged = new Proxy(ledger, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        if (p === "append") {
          return async () => {
            throw new Error("disk full");
          };
        }
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const out = await supplyChainExecutorAdapter.execute(
      mkCmd({
        stepId: "settle",
        payload: { shipmentId: "shp-m2", hopIndex: 0 },
      }),
      {
        step: {
          stepId: "settle",
          stepType: "supply-chain.settle",
          dependsOn: [],
          policyRefs: [],
          config: { hopIndex: 0 },
        },
        instance: mkInstance({
          id: "sc:shp-m2",
          workflowId: "supply-chain",
          context: { shipmentId: "shp-m2" },
          initiator: walletActor(CLIENT),
        }),
        deps: {
          shipment: {
            ledger: sabotaged as unknown as InMemoryEconLedgerStore,
            executor,
          },
        },
        matchedWallet: { value: CLIENT },
        signal: new AbortController().signal,
        attempt: 1,
        runtimeChainId: CHAIN,
        now: () => T0,
      } as never,
    );
    expect(out.status).toBe("FAILED");
    expect(
      (out as { reasonCode?: string }).reasonCode,
    ).toBe("SC_LEDGER_APPEND_FAILED");
    expect((out as { needsReconcile?: boolean }).needsReconcile).toBe(true);
  });
});

// ── R8 M-3: shipmentId is canonical-lowercase at authorizeStart ──────
describe("R8 M-3: uppercase shipment ids refuse", () => {
  const start = (over: Record<string, unknown>) =>
    buildProcessRuntimeDeps().authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-x",
      context: { shipmentId: "shp-x" },
      initiator: walletActor(CLIENT),
      caller: walletActor(CLIENT),
      ...over,
    } as never);

  it('"SHP-X" → SHIPMENT_ID_INVALID (canonical lowercase only)', () => {
    const r = start({
      context: { shipmentId: "SHP-X" },
      processInstanceId: "sc:shp-x",
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("SHIPMENT_ID_INVALID");
  });

  it("lowercase canonical id still passes", () => {
    expect(start({}).ok).toBe(true);
  });
});

// ── R8 Low-2: an empty plan must not be cached ──────────────────────
describe("R8 Low-2: pre-offer reads don't pin a stale empty plan", () => {
  it("lookup after the offer lands resolves roles, not a cached miss", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const lookup = roleBoundExpectedActor({ ledger, chainId: CHAIN });
    const instance = mkInstance({
      id: "sc:shp-r8",
      workflowId: "supply-chain",
      context: { shipmentId: "shp-r8" },
      initiator: walletActor(CLIENT),
    });
    const cmd = mkCmd({
      processInstanceId: "sc:shp-r8",
      kind: "CompleteStep",
    });
    // Read BEFORE the shipment exists → none (empty plan, not cached).
    const before = await lookup(cmd, {
      step: { stepId: "settle", stepType: "supply-chain.settle", dependsOn: [], policyRefs: [], config: {} },
      instance,
    } as never);
    expect((before as { kind: string }).kind).toBe("none");
    // Shipment lands — a second lookup inside the TTL must see it.
    await createShipment(
      {
        shipmentId: "shp-r8",
        client: CLIENT,
        hops: [{ receiver: STRANGER, amountUsdc: "10" }],
      },
      { ledger, executor: new InMemoryHopExecutor() },
    );
    const after = await lookup(cmd, {
      step: { stepId: "settle", stepType: "supply-chain.settle", dependsOn: [], policyRefs: [], config: {} },
      instance,
    } as never);
    expect((after as { kind: string }).kind).not.toBe("none");
  });
});

// ── R8 Low-4: route gates terminal instances ────────────────────────
describe("R8 Low-4: retry route refuses terminal instances", () => {
  it("a CANCELLED instance → 409, no row minted", async () => {
    const journal = new InMemoryJournalStore();
    await journal.insert({
      commandId: "init:proc-x",
      processInstanceId: "proc-x",
      stepId: "$init",
      kind: "StartProcess",
      payload: {
        workflowId: "route-wf",
        version: "1.0.0",
        initiator: walletActor(CLIENT),
      },
      status: "DONE",
    });
    await journal.insert({
      commandId: randomUUID(),
      processInstanceId: "proc-x",
      stepId: "$process",
      kind: "CancelProcess",
      payload: {},
      status: "DONE",
    });
    const { deps, instances } = mkDeps({ journal });
    instances.set("proc-x", mkInstance({ id: "proc-x", status: "CANCELLED" }));
    const app = new Hono();
    app.post(
      "/ops/processes/:id/steps/:stepId/retry",
      retryStepHandler(
        () => journal,
        () => deps,
      ),
    );
    const res = await app.request("/ops/processes/proc-x/steps/settle/retry", {
      method: "POST",
    });
    expect(res.status).toBe(409);
    const rows = await journal.listByInstance("proc-x", { limit: 50 });
    expect(rows.filter((h) => h.kind === "RetryStep").length).toBe(0);
  });
});

// ── R8 Low-5: type + all-refs subset ────────────────────────────────
describe("R8 Low-5: authorizeStart binds type + every ref", () => {
  const start = (over: Record<string, unknown>) =>
    buildProcessRuntimeDeps().authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-z",
      context: { shipmentId: "shp-z" },
      initiator: walletActor(CLIENT),
      caller: walletActor(CLIENT),
      ...over,
    } as never);

  it("different actor type → CALLER_INITIATOR_MISMATCH", () => {
    const r = start({
      initiator: { ...walletActor(CLIENT), type: "SYSTEM" },
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("CALLER_INITIATOR_MISMATCH");
  });

  it("initiator's foreign-chain ref absent from caller → mismatch", () => {
    const r = start({
      initiator: {
        type: "AI_AGENT",
        externalReferences: [
          {
            namespace: `eip155:${CHAIN}`,
            referenceType: "wallet",
            value: CLIENT,
          },
          {
            namespace: "eip155:1",
            referenceType: "wallet",
            value: STRANGER, // victim's foreign-chain wallet
          },
        ],
      },
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("CALLER_INITIATOR_MISMATCH");
  });
});
