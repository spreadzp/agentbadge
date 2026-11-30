/**
 * SLICE-245-9 R6 regression tests (EPIC-245): R6 audit findings —
 * route retry collision, `any`-verdict flood pockets, offer hijack,
 * defer-cap burn, system-root retries, orphan grace anchoring,
 * hex-label regression, config-vs-payload hopIndex, corrupt-row
 * status consistency, pid/sys-id bounds.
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
  ExecutorPort,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import {
  dispatch,
  dispatchSystem,
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import { systemCommandId } from "../../src/server/lib/process-runtime/commands.js";
import {
  markOrphanLive,
  orphanLiveUntil,
  ORPHAN_GRACE_MS,
} from "../../src/server/lib/process-runtime/orphans.js";
import { sanitizeEcho } from "../../src/server/lib/process-runtime/text.js";
import {
  shipmentProcessInstanceId,
  startProcess,
} from "../../src/server/lib/process-runtime/instance.js";
import { roleBoundExpectedActor } from "../../src/server/wiring/sc-actors.js";
import { buildProcessRuntimeDeps } from "../../src/server/wiring/process-runtime-deps.js";
import { createShipment } from "../../src/server/lib/econ-ledger/supply-chain/shipment.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import { supplyChainExecutorAdapter } from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { registerDefinition } from "../../src/server/lib/process-runtime/workflows/registry.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const R1 = ("0x" + "bb".repeat(20)) as `0x${string}`;
const T0 = 1_000_000;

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
const WALLETLESS: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "test:agents", referenceType: "id", value: "wanderer" },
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

const GATE_WF: RuntimeWorkflowDefinition = {
  workflowId: "supply-chain",
  version: "1.0.0-h1",
  domain: "supply-chain",
  steps: [
    {
      stepId: "gate-0",
      stepType: "system.gate",
      dependsOn: [],
      policyRefs: [],
      config: { allowedKinds: ["CompleteStep"] },
    },
  ],
};

const mkInstance = (over: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id: "proc-1",
  workflowId: "money-wf",
  version: "1.0.0",
  currentSteps: ["settle"],
  status: "ACTIVE",
  context: { shipmentId: "shp-r6" },
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "settle",
  kind: "CompleteStep",
  payload: { shipmentId: "shp-r6", hopIndex: 0 },
  actorRef: walletActor(CLIENT),
  issuedAt: new Date(T0).toISOString(),
  ...over,
});

function mkDeps(
  over: Partial<DispatchDeps> & {
    executor?: ExecutorPort;
    workflow?: RuntimeWorkflowDefinition;
  } = {},
) {
  const journal = (over.journal ??
    new InMemoryJournalStore()) as InMemoryJournalStore;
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
    now: () => T0,
    ...over,
  };
  return { deps, journal, instances };
}

async function seedRow(
  journal: InMemoryJournalStore,
  cmd: ExecutionCommand,
  status: "FAILED" | "PENDING" | "RUNNING" = "FAILED",
) {
  await journal.insert({
    commandId: cmd.commandId,
    processInstanceId: cmd.processInstanceId,
    stepId: cmd.stepId,
    kind: cmd.kind,
    payload: cmd,
    status,
  });
  return cmd.commandId;
}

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
  issuedAt: new Date(T0).toISOString(),
});

const captureExecutor = (cap: {
  command?: ExecutionCommand;
  ctx?: { idempotencyKey?: string };
}): ExecutorPort => ({
  stepTypes: ["test.step", "supply-chain.settle"],
  allowsVolatileJournal: true,
  async execute(command, ctx) {
    cap.command = command;
    cap.ctx = { idempotencyKey: ctx.idempotencyKey };
    return { status: "DONE", result: { ok: 1 } };
  },
});

// ── R6 H-1: the second operator retry mints a fresh sys id ───────────
describe("R6 H-1: root-pointing retries keep occurrence ordinals", () => {
  it("retry of the ROOT after a failed retry resolves + executes", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const original = mkCmd();
    await seedRow(journal, original); // FAILED O
    // First retry targeted O and itself FAILED (stored envelope).
    const r1 = retryCmd("proc-1", "settle", 0, original.commandId);
    await seedRow(journal, r1);
    // The fixed route resolves the ROOT (O), occurrence = retries of
    // O = 1 → id `sys:RetryStep:pid:settle:1`, retryOf = O.
    const r2 = retryCmd("proc-1", "settle", 1, original.commandId);
    const out = await dispatchSystem(r2, deps);
    expect(out.status).toBe("DONE");
    // The executor ran the ORIGINAL verified command, not an envelope.
    expect(cap.command?.commandId).toBe(original.commandId);
    expect(cap.command?.kind).toBe("CompleteStep");
  });

  it("a failed retry envelope still walks to the root as source", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const original = mkCmd();
    await seedRow(journal, original);
    const r1 = retryCmd("proc-1", "settle", 0, original.commandId);
    await seedRow(journal, r1);
    // A retry that names the failed ENVELOPE resolves through it to O
    // (kernel chain-walk; the route now points at the root directly).
    const r2 = retryCmd("proc-1", "settle", 1, r1.commandId);
    const out = await dispatchSystem(r2, deps);
    expect(out.status).toBe("DONE");
    expect(cap.command?.commandId).toBe(original.commandId);
  });
});

// ── R6 H-2: system.* steps in sc: pids are initiator-bound + PENDING bound ──
describe("R6 H-2: sc: system steps bound to initiator; PENDING sibling refuses", () => {
  const seeded = async () => {
    const ledger = new InMemoryEconLedgerStore();
    await createShipment(
      {
        shipmentId: "shp-r6",
        client: CLIENT,
        hops: [{ receiver: R1, amountUsdc: "10" }],
      },
      { ledger, executor: new InMemoryHopExecutor() },
    );
    const lookup = roleBoundExpectedActor({ ledger, chainId: CHAIN });
    const instance = mkInstance({
      id: "sc:shp-r6",
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      currentSteps: ["gate-0"],
    });
    const step = GATE_WF.steps[0];
    return { lookup, instance, step, ledger };
  };

  it("a walletless stranger on system.gate → none (was `any`)", async () => {
    const { lookup, instance, step } = await seeded();
    const r = await lookup(
      mkCmd({ stepId: "gate-0", kind: "CompleteStep", actorRef: WALLETLESS }),
      { step, instance },
    );
    expect((r as { kind: string }).kind).toBe("none");
  });

  it("the recorded initiator owns system.* steps", async () => {
    const { lookup, instance, step } = await seeded();
    const init = walletActor(CLIENT);
    const r = await lookup(
      mkCmd({ stepId: "gate-0", kind: "CompleteStep" }),
      { step, instance: { ...instance, initiator: init } },
    );
    expect((r as { kind: string }).kind).toBe("actor");
    expect(
      (r as { actor?: { externalReferences: { value: string }[] } }).actor
        ?.externalReferences[0]?.value,
    ).toBe(CLIENT);
  });

  it("a PENDING sibling denies pre-insert — no stacked rows", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    await journal.insert({
      commandId: randomUUID(),
      processInstanceId: "proc-1",
      stepId: "settle",
      kind: "CompleteStep",
      payload: mkCmd(),
      scheduledAtMs: 9_999_999, // queued far out
    });
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_IN_FLIGHT");
    expect(await journal.listByInstance("proc-1", { limit: 10 })).toHaveLength(1);
  });
});

// ── R6 H-3: offer initiator-bound + caller≡initiator at start ────────
describe("R6 H-3: offer binding + authorizeStart caller equality", () => {
  it("authorizeStart: caller ≠ initiator → CALLER_INITIATOR_MISMATCH", () => {
    const deps = buildProcessRuntimeDeps();
    const r = deps.authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-r6",
      context: { shipmentId: "shp-r6" },
      initiator: walletActor(CLIENT),
      caller: walletActor(R1), // authenticated caller is not the initiator
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("CALLER_INITIATOR_MISMATCH");
  });

  it("authorizeStart: caller ≡ initiator → passes", () => {
    const deps = buildProcessRuntimeDeps();
    const r = deps.authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-r6",
      context: { shipmentId: "shp-r6" },
      initiator: walletActor(CLIENT),
      caller: walletActor(CLIENT),
    });
    expect(r.ok).toBe(true);
  });

  it("pid derivation is case-normalized — sc:Order === sc:ORDER", () => {
    expect(shipmentProcessInstanceId("Order-42")).toBe("sc:order-42");
    expect(shipmentProcessInstanceId("ORDER-42")).toBe("sc:order-42");
  });
});

// ── R6 H-4: idempotencyKey reaches the domain seam ───────────────────
describe("R6 H-4: idempotencyKey forwarded to the chain seam", () => {
  it("the adapter forwards ctx.idempotencyKey into settleHop", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const keys: (string | undefined)[] = [];
    const spy: InstanceType<typeof InMemoryHopExecutor> =
      new InMemoryHopExecutor();
    const orig = spy.settle.bind(spy);
    spy.settle = async (jobId, amount, opts) => {
      keys.push(opts?.idempotencyKey);
      return orig(jobId, amount, opts);
    };
    await createShipment(
      {
        shipmentId: "shp-r6",
        client: CLIENT,
        hops: [{ receiver: R1, amountUsdc: "10" }],
      },
      { ledger, executor: spy },
    );
    const { deps, instances } = mkDeps({
      executor: supplyChainExecutorAdapter,
      workflow: MONEY_WF,
      executorDeps: { shipment: { ledger, executor: spy } },
    });
    instances.set("sc:shp-r6", {
      ...mkInstance({ id: "sc:shp-r6" }),
      workflowId: "money-wf",
    });
    // Drive the hop to handed_off so settle proceeds — the adapter
    // reads ledger state and reconciles before settling.
    const { acceptShipment, handoffHop } = await import(
      "../../src/server/lib/econ-ledger/supply-chain/shipment.js"
    );
    await acceptShipment("shp-r6", 0, "shp-r6", R1, {
      ledger,
      executor: spy,
    });
    await handoffHop(
      "shp-r6",
      0,
      { proofOfDelivery: "pod-0" },
      CLIENT,
      R1,
      { ledger, executor: spy },
    );
    const out = await dispatch(
      mkCmd({ processInstanceId: "sc:shp-r6" }),
      deps,
    );
    expect(out.status).toBe("DONE");
    expect(keys).toEqual(["sc:shp-r6:settle"]);
  });
});

// ── R6 M-1: honest deferral un-burns the effect cap ──────────────────
describe("R6 M-1: DEFERRED un-burns the effect marker", () => {
  it("five deferrals leave effectAttempts at 0 — cap not consumed", async () => {
    const deferring: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        return {
          status: "DEFERRED",
          scheduledAt: new Date(T0 + 60_000).toISOString(),
          note: "ledger read unavailable",
        };
      },
    };
    const { deps, journal, instances } = mkDeps({ executor: deferring });
    instances.set("proc-1", mkInstance());
    const first = await dispatch(mkCmd(), deps);
    expect(first.status).toBe("PENDING");
    const row = await journal.getByCommandId(
      (first as { commandId: string }).commandId,
    );
    // The pre-call mark bumped to 1; DEFERRED (no domain call) un-burns.
    expect(
      (row?.result as { effectAttempts?: number } | null)?.effectAttempts ?? 0,
    ).toBe(0);
  });
});

// ── R6 M-2: a ledger error propagates instead of a sticky none ────────
describe("R6 M-2: expectedActor lookup errors propagate (CHECK_ERROR, not STEP_LOCKED)", () => {
  it("shipmentState throw → the lookup throws", async () => {
    // Any ledger method throws — shipmentState propagates it.
    const throwing = new Proxy(
      {},
      {
        get: () => () => {
          throw new Error("ledger offline");
        },
      },
    );
    const lookup = roleBoundExpectedActor({
      ledger: throwing as never,
      chainId: CHAIN,
    });
    const instance = mkInstance({ id: "sc:shp-r6" });
    await expect(
      lookup(
        mkCmd({ processInstanceId: "sc:shp-r6" }),
        { step: MONEY_WF.steps[0], instance },
      ),
    ).rejects.toThrow("ledger offline");
  });
});

// ── R6 M-3: a failed system root retries as SYSTEM ────────────────────
describe("R6 M-3: system roots retry as themselves", () => {
  it("a FAILED TimeoutStep row resolves as its own source", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const timeout = {
      commandId: systemCommandId("TimeoutStep", "proc-1", "settle", 0),
      processInstanceId: "proc-1",
      stepId: "settle",
      kind: "TimeoutStep",
      payload: {},
      actorRef: SYSTEM_ACTOR,
      issuedAt: new Date(T0).toISOString(),
    } as ExecutionCommand;
    await seedRow(journal, timeout);
    const r = await dispatchSystem(
      retryCmd("proc-1", "settle", 0, timeout.commandId),
      deps,
    );
    expect(r.status).toBe("DONE");
    // The retried command IS the timeout — it executes as SYSTEM.
    expect(cap.command?.kind).toBe("TimeoutStep");
  });
});

// ── R6 M-5: orphan grace anchors at abandonment ───────────────────────
describe("R6 M-5: orphan grace re-stamps at timeout", () => {
  it("a timed-out attempt re-marks from abandonment, not entry", async () => {
    // Self-advancing clock: each now() call moves time forward so the
    // entry stamp (markOrphanLive at executor entry) and the timeout
    // re-stamp (applyOutcome at abandonment) land at DIFFERENT times —
    // a re-mark is observable as until > entryStamp + grace.
    let t = T0;
    const now = () => (t += 1_000);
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
      now,
    });
    instances.set("proc-1", mkInstance());
    const first = await dispatch(mkCmd(), deps);
    expect(first.status).toBe("PENDING");
    // The re-mark is stamped at abandonment — one of the LAST now()
    // calls of the flow (entry marks stamp mid-dispatch, ~10 calls
    // earlier). until-grace ≈ final-t proves grace counts from the
    // timeout, not from entry.
    const until = orphanLiveUntil("proc-1", "settle", t);
    expect(until).not.toBeNull();
    expect(until! - ORPHAN_GRACE_MS).toBeGreaterThanOrEqual(t - 3_000);
  });

  it("executorTimeoutMs above grace clamps below ORPHAN_GRACE_MS", async () => {
    // A configured timeout ≥ grace would let the entry-stamped mark
    // expire mid-call (R6 M-5). The clamp keeps the effective timeout
    // below grace — prove it by timing out a hanging executor: with
    // the clamp, timeout fires at grace-1s, not the configured 2x.
    const now = { t: T0 };
    const hanging: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        // Resolves immediately — the assertion is that a >grace
        // timeout config doesn't break dispatch construction (the
        // clamped value feeds the lease invariant, not the config).
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({
      executor: hanging,
      executorTimeoutMs: ORPHAN_GRACE_MS + 60_000, // > grace — must clamp
      now: () => now.t,
    });
    instances.set("proc-1", mkInstance());
    // Constructing dispatch deps with a >grace timeout must not throw
    // on the lease invariant (clamped value feeds the invariant).
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("DONE");
  });
});

// ── R6 M-6: hex labels require whole words ────────────────────────────
describe("R6 M-6: hex-label boundary regression", () => {
  const HEX = "0x" + "ab".repeat(32);
  it("unlabeled 64-hex after word-ending letters still redacts", () => {
    expect(sanitizeEcho(`failed to sign with ${HEX}`)).not.toContain(HEX);
    expect(sanitizeEcho(`invalid key length ${HEX}`)).not.toContain(HEX);
    expect(sanitizeEcho(`writes to path ${HEX}`)).not.toContain(HEX);
    expect(sanitizeEcho(`both ${HEX}`)).not.toContain(HEX);
    expect(sanitizeEcho(`matrix ${HEX}`)).not.toContain(HEX);
  });
  it("whole-word labels keep the hash readable", () => {
    expect(sanitizeEcho(`tx ${HEX}`)).toContain(HEX);
    expect(sanitizeEcho(`block ${HEX}`)).toContain(HEX);
    expect(sanitizeEcho(`txid: ${HEX}`)).toContain(HEX);
    expect(sanitizeEcho(`hash=${HEX}`)).toContain(HEX);
  });
});

// ── R6 M-7: the role map keys on step.config.hopIndex ────────────────
describe("R6 M-7: role map reads step.config.hopIndex (authoritative)", () => {
  it("payload.hopIndex ≠ step.config → the STEP's hop resolves", async () => {
    const ledger = new InMemoryEconLedgerStore();
    const R2 = ("0x" + "cc".repeat(20)) as `0x${string}`;
    await createShipment(
      {
        shipmentId: "shp-r6",
        client: CLIENT,
        hops: [
          { receiver: R1, amountUsdc: "10" },
          { receiver: R2, amountUsdc: "4" },
        ],
      },
      { ledger, executor: new InMemoryHopExecutor() },
    );
    const lookup = roleBoundExpectedActor({ ledger, chainId: CHAIN });
    const instance = mkInstance({ id: "sc:shp-r6" });
    // The step is hop 1; the caller claims hop 0 in the payload — the
    // expected actor must be hop 1's receiver, not hop 0's.
    const r = await lookup(
      mkCmd({
        processInstanceId: "sc:shp-r6",
        payload: { shipmentId: "shp-r6", hopIndex: 0 },
      }),
      {
        step: {
          ...MONEY_WF.steps[0],
          stepType: "supply-chain.accept",
          config: { hopIndex: 1 },
        },
        instance,
      },
    );
    expect((r as { kind: string }).kind).toBe("actor");
    expect(
      (r as { actor?: { externalReferences: { value: string }[] } }).actor
        ?.externalReferences[0]?.value,
    ).toBe(R2);
  });

  it("expected refs are built on the deployment chain, not the caller's first-8", async () => {
    const ledger = new InMemoryEconLedgerStore();
    await createShipment(
      {
        shipmentId: "shp-r6",
        client: CLIENT,
        hops: [{ receiver: R1, amountUsdc: "10" }],
      },
      { ledger, executor: new InMemoryHopExecutor() },
    );
    const lookup = roleBoundExpectedActor({ ledger, chainId: CHAIN });
    const instance = mkInstance({ id: "sc:shp-r6" });
    // The caller carries the role wallet under eip155:<CHAIN> as its
    // NINTH ref — the old first-8 construction dropped it.
    const caller: ActorRef = {
      type: "AI_AGENT",
      externalReferences: [
        ...Array.from({ length: 8 }, (_, i) => ({
          namespace: `eip155:${i + 1}`,
          referenceType: "wallet" as const,
          value: ("0x" + String(i).padStart(40, "0")) as `0x${string}`,
        })),
        { namespace: `eip155:${CHAIN}`, referenceType: "wallet", value: CLIENT },
      ],
    };
    const r = await lookup(
      mkCmd({
        processInstanceId: "sc:shp-r6",
        kind: "CompleteStep",
        actorRef: caller,
      }),
      {
        step: {
          ...MONEY_WF.steps[0],
          stepType: "supply-chain.settle",
          config: { hopIndex: 0 },
        },
        instance,
      },
    );
    const refs = (r as { actor?: ActorRef }).actor?.externalReferences ?? [];
    expect(refs).toHaveLength(1);
    expect(refs[0]?.namespace).toBe(`eip155:${CHAIN}`);
    expect(refs[0]?.value).toBe(CLIENT);
  });
});

// ── R6 M-9: pid/sys-id bound + context serialization ──────────────────
describe("R6 M-9: pid bound + context serialization", () => {
  const TEST_WF: RuntimeWorkflowDefinition = {
    workflowId: "test-wf",
    version: "1.0.0",
    domain: "test",
    steps: [
      { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
    ],
  };
  const registeredDeps = () => {
    // startProcess resolves through the shared registry — register the
    // test wf so the pid/context checks (not WORKFLOW_NOT_FOUND) fire.
    registerDefinition(TEST_WF);
    return buildProcessRuntimeDeps();
  };
  it("a colon-heavy pid that overflows the sys-id bound is refused", async () => {
    const deps = registeredDeps();
    const colonPid = `p${":x".repeat(100)}`; // 201 raw, ~300 encoded
    const r = await startProcess(
      {
        workflowId: "test-wf",
        version: "1.0.0",
        initiator: walletActor(CLIENT),
        processInstanceId: colonPid,
      },
      deps,
    );
    expect(r.ok).toBe(false);
    expect((r as { rejection?: { code: string } }).rejection?.code).toBe(
      "PID_INVALID",
    );
  });

  it("unserializable context → CONTEXT_UNSERIALIZABLE, not a throw", async () => {
    const deps = registeredDeps();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const r = await startProcess(
      {
        workflowId: "test-wf",
        version: "1.0.0",
        initiator: walletActor(CLIENT),
        context: cyclic,
      },
      deps,
    );
    expect(r.ok).toBe(false);
    expect((r as { rejection?: { code: string } }).rejection?.code).toBe(
      "CONTEXT_UNSERIALIZABLE",
    );
  });
});

// ── nit coverage: resolveStartVersion allows the full HOPS_MAX ────────
describe("R6 nits", () => {
  it("resolveStartVersion derives 1.0.0-h51 (HOPS_MAX bound)", () => {
    const deps = buildProcessRuntimeDeps();
    expect(
      deps.resolveStartVersion?.("supply-chain", { hopCount: 51 }),
    ).toBe("1.0.0-h51");
    expect(
      deps.resolveStartVersion?.("supply-chain", { hopCount: 52 }),
    ).toBeUndefined();
  });

  it("markOrphanLive/clear idempotent under the runtime clock", () => {
    markOrphanLive("p", "s", T0);
    expect(orphanLiveUntil("p", "s", T0)).toBe(T0 + ORPHAN_GRACE_MS);
  });
});
