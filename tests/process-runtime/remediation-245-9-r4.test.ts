/**
 * SLICE-245-9 round-4 (EPIC-245): R4 remediation regressions — one
 * test per finding class from reviews/process-runtime-REVIEW-R4.md.
 *  H-1 RetryStep re-derivation (SYSTEM marker never reaches the
 *      executor — the original verified command does)
 *  H-2 pre-insert authorization (non-owner denials never journal)
 *  H-3 step-level single-flight (RUNNING sibling → STEP_IN_FLIGHT)
 *  H-4 shipment binding (unbound instance can't run supply-chain.*;
 *      authorizeStart receives the pid)
 *  M-1 effectAttempts counter (executor-bound requeues only)
 *  M-4 stored-payload/column consistency (forged row → terminal)
 *  M-5 curated seam deps (no journal on the seam surface)
 *  M-6 sanitizer + denied() bounded commandId
 *  M-7 registered wait/timeout defs must pin config.until/deadline
 *  M-8 reconcile plan-shape + missing-actor (foreign, not TypeError)
 *  M-9 ProcessView.truncated flag on a windowed read
 *  M-10 chainId strict decimal parse; initiator/context bounds
 *  M-11 isProcessLocked counts holders only
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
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
import { systemCommandId } from "../../src/server/lib/process-runtime/commands.js";
import {
  getProcess,
  startProcess,
  HISTORY_READ_LIMIT,
} from "../../src/server/lib/process-runtime/instance.js";
import { isProcessLocked, withProcessLock } from "../../src/server/lib/process-runtime/locks.js";
import { sanitizeEcho } from "../../src/server/lib/process-runtime/text.js";
import { denied } from "../../src/server/lib/process-runtime/dispatch-replay.js";
import { validateRuntimeWorkflow } from "../../src/server/lib/process-runtime/workflow-validation.js";
import { loadProcessRuntime } from "../../src/config/env/process-runtime.js";
import {
  SC_EFFECT_FOREIGN,
  SC_SHIPMENT_UNBOUND,
  supplyChainExecutorAdapter,
} from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { reconciled } from "../../src/server/lib/process-runtime/adapters/sc-reconcile.js";
import { InMemoryEconLedgerStore } from "@agentbadge/database";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import { SUPPLY_CHAIN_V1 } from "../../src/server/lib/process-runtime/workflows/supply-chain.v1.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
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
  currentSteps: ["a", "b"],
  status: "ACTIVE",
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "a",
  kind: "CompleteStep",
  payload: {},
  actorRef: AGENT_A,
  issuedAt: new Date(1_000_000).toISOString(),
  ...over,
});

const retryCmd = (pid: string, stepId: string, occurrence: number): ExecutionCommand => ({
  commandId: systemCommandId("RetryStep", pid, stepId, occurrence),
  processInstanceId: pid,
  stepId,
  kind: "RetryStep",
  payload: {},
  actorRef: SYSTEM_ACTOR,
  issuedAt: new Date(1_000_000).toISOString(),
});

interface Capture {
  command?: ExecutionCommand;
  matchedWallet?: { namespace: string; value: string };
}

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

/** Executor that records the command + ctx it ran with. */
const captureExecutor = (cap: Capture): ExecutorPort => ({
  stepTypes: ["test.step", "supply-chain.settle"],
  allowsVolatileJournal: true,
  async execute(command, ctx) {
    cap.command = command;
    cap.matchedWallet = ctx.matchedWallet;
    return { status: "DONE", result: { ok: 1 } };
  },
});

async function seedFailedRow(
  journal: InMemoryJournalStore,
  stepId: string,
  storedCommand: ExecutionCommand | Record<string, unknown>,
) {
  // R5 M-1: the row's commandId must equal the stored command's own
  // id — dispatch always writes them consistent, and the retry
  // source walk refuses rows where they disagree.
  const id =
    typeof (storedCommand as { commandId?: unknown }).commandId === "string"
      ? (storedCommand as { commandId: string }).commandId
      : randomUUID();
  await journal.insert({
    commandId: id,
    processInstanceId: "proc-1",
    stepId,
    kind: "CompleteStep",
    payload: storedCommand,
    status: "FAILED",
  });
  return id;
}

describe("R4 H-1: RetryStep re-derivation", () => {
  it("the executor runs the ORIGINAL stored command — never the SYSTEM marker", async () => {
    const cap: Capture = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
      workflow: MONEY_WF,
      // {any} — ownership leg re-runs AS the original actor (R4 M-10:
      // reason required on the verdict).
      expectedActor: () => ({ kind: "any" as const, reason: "custody" }),
      allowUnconstrainedActor: false,
    });
    instances.set(
      "proc-1",
      mkInstance({ workflowId: "money-wf", currentSteps: ["settle"] }),
    );
    const original = mkCmd({
      stepId: "settle",
      payload: { shipmentId: "shp-h1", hopIndex: 0 },
      actorRef: walletActor(CLIENT),
    });
    await seedFailedRow(journal as InMemoryJournalStore, "settle", original);

    const r = await dispatchSystem(retryCmd("proc-1", "settle", 1), deps);
    expect(r.status).toBe("DONE");
    // The executor saw the stored command verbatim — payload intact,
    // the original wallet actor, not the ops SYSTEM marker.
    expect(cap.command?.stepId).toBe("settle");
    expect(cap.command?.payload).toEqual(original.payload);
    expect(cap.command?.actorRef).toEqual(original.actorRef);
    expect(cap.matchedWallet?.value).toBe(CLIENT);
  });

  it("RetryStep on a step that never failed → DENIED RETRY_NOT_FAILED", async () => {
    const cap: Capture = {};
    const { deps, instances } = mkDeps({
      executor: captureExecutor(cap),
      expectedActor: () => ({ kind: "any" as const, reason: "custody" }),
      allowUnconstrainedActor: false,
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatchSystem(retryCmd("proc-1", "a", 1), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("RETRY_NOT_FAILED");
    expect(cap.command).toBeUndefined(); // executor never ran
  });

  it("stored payload unparseable → DENIED RETRY_SOURCE_MALFORMED", async () => {
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor({}),
      expectedActor: () => ({ kind: "any" as const, reason: "custody" }),
      allowUnconstrainedActor: false,
    });
    instances.set("proc-1", mkInstance());
    await seedFailedRow(journal as InMemoryJournalStore, "a", { bogus: 1 });
    const r = await dispatchSystem(retryCmd("proc-1", "a", 1), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("RETRY_SOURCE_MALFORMED");
  });
});

describe("R4 H-2: pre-insert authorization", () => {
  it("non-owner domain dispatch → DENIED, ZERO journal rows", async () => {
    const { deps, journal, instances } = mkDeps({
      executor: okExecutor,
      expectedActor: () => ({ kind: "actor" as const, actor: AGENT_B }),
      allowUnconstrainedActor: false,
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd({ actorRef: AGENT_A }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_MISMATCH");
    // R4 H-2: the denial never journalled — a foreign actor can't
    // append rows that flood the history window into HISTORY_TRUNCATED.
    expect(await journal.listByInstance("proc-1")).toHaveLength(0);
  });

  it("cancel by a non-initiator → DENIED CANCEL_NOT_AUTHORIZED, no row", async () => {
    const { deps, journal, instances } = mkDeps({
      expectedActor: () => ({ kind: "any" as const, reason: "x" }),
    });
    instances.set("proc-1", mkInstance({ initiator: AGENT_B }));
    const r = await dispatch(
      mkCmd({
        kind: "CancelProcess",
        stepId: "$cancel",
        actorRef: AGENT_A,
      }),
      deps,
    );
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("CANCEL_NOT_AUTHORIZED");
    expect(await journal.listByInstance("proc-1")).toHaveLength(0);
  });
});

describe("R4 H-3: step-level single-flight", () => {
  it("RUNNING sibling on the step → DENIED STEP_IN_FLIGHT, no row", async () => {
    const cap: Capture = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    const siblingId = randomUUID();
    await journal.insert({
      commandId: siblingId,
      processInstanceId: "proc-1",
      stepId: "a",
      kind: "CompleteStep",
      payload: mkCmd(),
    });
    await journal.claim(siblingId, { owner: "other", untilMs: 2_000_000 });
    const r = await dispatch(mkCmd({ stepId: "a" }), deps);
    // R5 H-3: the single-flight refusal moved PRE-insert — the caller
    // gets a DENIED verdict and re-issues later; no flood row lands
    // (R4 semantics deferred the row PENDING inside the journal).
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_IN_FLIGHT");
    expect(cap.command).toBeUndefined(); // single-flight held
    const row = await journal.getByCommandId(r.commandId);
    expect(row).toBeNull(); // never journalled
  });

  it("PENDING sibling BLOCKS — a queued attempt is the step's next run (R6 H-2)", async () => {
    const cap: Capture = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance());
    await journal.insert({
      commandId: randomUUID(),
      processInstanceId: "proc-1",
      stepId: "a",
      kind: "CompleteStep",
      payload: mkCmd(),
      scheduledAtMs: 9_999_999, // queued far out
    });
    // R6 H-2: the queued row IS the step's next attempt — a second
    // command must not stack another PENDING row (the `any`-verdict
    // flood bound; the pre-R6 contract let each request land one).
    const r = await dispatch(mkCmd({ stepId: "a" }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("STEP_IN_FLIGHT");
    expect(await journal.listByInstance("proc-1", { limit: 10 })).toHaveLength(1);
  });
});

describe("R4 H-4: shipment binding", () => {
  const ledger = () => new InMemoryEconLedgerStore();
  const scDeps = () => {
    const l = ledger();
    const { deps, journal, instances } = mkDeps({
      executor: supplyChainExecutorAdapter,
      workflow: SUPPLY_CHAIN_V1,
      expectedActor: () => ({ kind: "any" as const, reason: "custody" }),
      allowUnconstrainedActor: false,
      executorDeps: {
        shipment: { ledger: l, executor: new InMemoryHopExecutor() },
      },
    });
    return { deps, journal, instances, ledger: l };
  };

  it("supply-chain step on an UNBOUND instance → DENIED SC_SHIPMENT_UNBOUND", async () => {
    const { deps, instances } = scDeps();
    // No context.shipmentId — the process never bound a shipment.
    instances.set(
      "proc-1",
      mkInstance({
        workflowId: SUPPLY_CHAIN_V1.workflowId,
        version: SUPPLY_CHAIN_V1.version,
        currentSteps: ["offer"],
      }),
    );
    const r = await dispatch(
      mkCmd({
        stepId: "offer",
        actorRef: walletActor(CLIENT),
        payload: {
          shipmentId: "shp-unbound",
          hops: [{ receiver: CLIENT, amountUsdc: "1" }],
        },
      }),
      deps,
    );
    // A payload-only shipmentId must NOT bind the step (R4 H-4) —
    // the adapter refuses and the denial leg lands CANCELLED.
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe(SC_SHIPMENT_UNBOUND);
  });

  it("authorizeStart receives the resolved pid (one-instance-per-binding)", async () => {
    const journal = new InMemoryJournalStore();
    let seenPid: string | undefined;
    const r = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: AGENT_A,
        processInstanceId: "sc:shp-42",
        context: { shipmentId: "shp-42" },
      },
      {
        journal,
        resolveWorkflow: () => WF,
        authorizeStart: (a) => {
          seenPid = a.processInstanceId;
          return { ok: true as const };
        },
        resolveStartVersion: () => undefined,
      },
    );
    expect(r.ok).toBe(true);
    expect(seenPid).toBe("sc:shp-42"); // wiring enforces pid === binding
  });
});

describe("R4 M-1: effectAttempts counter", () => {
  it("executor-bound requeue bumps result.effectAttempts by exactly 1", async () => {
    const malformed: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        return {} as never; // unknown effect state → money requeue
      },
    };
    const { deps, journal, instances } = mkDeps({
      executor: malformed,
      workflow: MONEY_WF,
    });
    instances.set(
      "proc-1",
      mkInstance({ workflowId: "money-wf", currentSteps: ["settle"] }),
    );
    const cmd = mkCmd({ stepId: "settle" });
    await journal.insert({
      commandId: cmd.commandId,
      processInstanceId: "proc-1",
      stepId: "settle",
      kind: "CompleteStep",
      payload: cmd,
    });
    const r = await resumeCommand(cmd, deps);
    expect(r.status).toBe("PENDING"); // money retry, not FAILED
    const row = await journal.getByCommandId(cmd.commandId);
    expect((row?.result as { effectAttempts?: number })?.effectAttempts).toBe(1);
  });
});

describe("R4 M-4: stored-payload consistency", () => {
  it("row whose payload disagrees with its columns → terminal COMMAND_ROW_MISMATCH", async () => {
    const cap: Capture = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set("proc-1", mkInstance({ currentSteps: ["b"] }));
    // Forged row: columns say step b, the stored command says step a.
    const forged = mkCmd({ stepId: "a" });
    await journal.insert({
      commandId: forged.commandId,
      processInstanceId: "proc-1",
      stepId: "b",
      kind: forged.kind,
      payload: forged,
    });
    const r = await resumeCommand(mkCmd({ stepId: "b", commandId: forged.commandId }), deps);
    expect(r.reasonCode).toBe("COMMAND_ROW_MISMATCH");
    const row = await journal.getByCommandId(forged.commandId);
    expect(row?.status).toBe("CANCELLED"); // corrupt → terminal, never executed
    expect(cap.command).toBeUndefined();
  });
});

describe("R4 M-5: curated seam deps", () => {
  it("policy seam sees executorDeps fields — never journal/auth internals", async () => {
    let seamDeps: Record<string, unknown> | undefined;
    const { deps, instances } = mkDeps({
      executor: okExecutor,
      executorDeps: { shipment: { marker: true } },
      policy: {
        evaluate: async (_cmd, ctx) => {
          seamDeps = (ctx as { deps?: Record<string, unknown> }).deps;
          return { verdict: "ALLOW" as const };
        },
      },
    });
    instances.set("proc-1", mkInstance());
    const r = await dispatch(mkCmd(), deps);
    expect(r.status).toBe("DONE");
    expect(seamDeps?.shipment).toEqual({ marker: true });
    // Kernel internals must not ride the seam surface (R4 M-5).
    expect(seamDeps?.journal).toBeUndefined();
    expect(seamDeps?.authenticateActor).toBeUndefined();
    expect(seamDeps?.expectedActor).toBeUndefined();
  });
});

describe("R4 M-6: sanitizer + bounded denial echo", () => {
  it("credential value ending in '=' redacts WHOLE — not just the tail", () => {
    // Old regex required a non-'=' final char: "abc=def" leaked "abc=",
    // "x==" leaked the whole value. Now the WHOLE value redacts.
    expect(sanitizeEcho("sig=abc=def")).toBe("sig=[redacted]");
    expect(sanitizeEcho("key: s3cr3t==")).toBe("key:[redacted]");
    expect(sanitizeEcho("api_key=live_abc123&x=1")).toBe("api_key=[redacted]&x=1");
  });

  it("denied() bounds a caller-controlled commandId", () => {
    const out = denied("x".repeat(900), "C", "m");
    expect(out.commandId.length).toBeLessThanOrEqual(256);
  });
});

describe("R4 M-7: registered wait/timeout must pin schedule", () => {
  it("system.wait without config.until → WORKFLOW_BAD_CONFIG at registration", () => {
    const wf: RuntimeWorkflowDefinition = {
      workflowId: "wait-wf",
      version: "1.0.0",
      domain: "test",
      steps: [
        { stepId: "w", stepType: "system.wait", dependsOn: [], policyRefs: [] },
      ],
    };
    const issues = validateRuntimeWorkflow(wf);
    expect(issues.some((i) => i.code === "WORKFLOW_BAD_CONFIG" && i.stepId === "w")).toBe(true);
  });
});

describe("R4 M-8: reconcile shape + missing actor", () => {
  it("committed plan with a different hop count → SC_EFFECT_FOREIGN", () => {
    const state = {
      hops: [{ hopIndex: 0, status: "offered" as const }, { hopIndex: 1, status: "offered" as const }],
      client: CLIENT,
      events: [{ kind: "work_offer", seq: 1, actor: CLIENT }],
    };
    const out = reconciled("supply-chain.offer", state, CLIENT, undefined, 1);
    expect(out?.status).toBe("REJECTED");
    expect((out as { reasonCode?: string })?.reasonCode).toBe(SC_EFFECT_FOREIGN);
  });

  it("ledger event with empty actor → foreign ground truth, never a TypeError", () => {
    const state = {
      hops: [{ hopIndex: 0, status: "paid" as const }],
      client: CLIENT,
      events: [{ kind: "pay", seq: 3, actor: "" }],
    };
    const out = reconciled("supply-chain.settle", state, CLIENT, 0);
    expect(out?.status).toBe("REJECTED");
    expect((out as { reasonCode?: string })?.reasonCode).toBe(SC_EFFECT_FOREIGN);
  });
});

describe("R4 M-9: ProcessView.truncated", () => {
  it("a full history window marks the view truncated", async () => {
    const journal = new InMemoryJournalStore();
    const deps = {
      journal,
      resolveWorkflow: (id: string, v: string) =>
        id === WF.workflowId && v === WF.version ? WF : undefined,
      authorizeStart: () => ({ ok: true as const }),
      resolveStartVersion: () => undefined,
    };
    await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: AGENT_A,
        processInstanceId: "proc-full",
      },
      deps,
    );
    for (let i = 0; i < HISTORY_READ_LIMIT + 5; i += 1) {
      await journal.insert({
        commandId: randomUUID(),
        processInstanceId: "proc-full",
        stepId: `fill-${i}`,
        kind: "CompleteStep",
        payload: { i },
        status: "DONE",
      });
    }
    const view = await getProcess("proc-full", deps);
    expect(view).not.toBeNull();
    expect(view?.truncated).toBe(true);
  });
});

describe("R4 M-10: chain pin + start bounds", () => {
  const saved = { ...process.env };
  const withEnv = (kv: Record<string, string>, run: (errors: string[]) => void) => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("PROCESS_")) delete process.env[k];
    }
    Object.assign(process.env, kv);
    try {
      const errors: string[] = [];
      loadProcessRuntime(errors);
      run(errors);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (k.startsWith("PROCESS_")) delete process.env[k];
      }
      Object.assign(process.env, saved);
    }
  };

  it("PROCESS_RUNTIME_CHAIN_ID rejects hex/scientific/padded forms", () => {
    for (const bad of ["0x1", "1e3", " 5042002", "5042002 ", "", "abc"]) {
      withEnv(
        { PROCESS_RUNTIME_ENABLED: "true", PROCESS_RUNTIME_CHAIN_ID: bad },
        (errors) => {
          expect(errors.length).toBeGreaterThan(0);
        },
      );
    }
    withEnv(
      { PROCESS_RUNTIME_ENABLED: "true", PROCESS_RUNTIME_CHAIN_ID: "5042002" },
      (errors) => expect(errors).toHaveLength(0),
    );
  });

  it("malformed initiator → INITIATOR_INVALID, no init row", async () => {
    const journal = new InMemoryJournalStore();
    const r = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: { bogus: true } as unknown as ActorRef,
        processInstanceId: "proc-init-bad",
      },
      {
        journal,
        resolveWorkflow: () => WF,
        authorizeStart: () => ({ ok: true as const }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rejection.code).toBe("INITIATOR_INVALID");
    expect(await journal.getByCommandId("init:proc-init-bad")).toBeNull();
  });

  it("oversize context → CONTEXT_TOO_LARGE before authz", async () => {
    const r = await startProcess(
      {
        workflowId: WF.workflowId,
        version: WF.version,
        initiator: AGENT_A,
        processInstanceId: "proc-big-ctx",
        context: { blob: "x".repeat(9_000) },
      },
      {
        journal: new InMemoryJournalStore(),
        resolveWorkflow: () => WF,
        authorizeStart: () => ({ ok: true as const }),
        resolveStartVersion: () => undefined,
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rejection.code).toBe("CONTEXT_TOO_LARGE");
  });
});

describe("R4 M-11: isProcessLocked counts holders only", () => {
  it("queued waiters don't report as locked; the executing holder does", async () => {
    expect(isProcessLocked("pid-lock")).toBe(false);
    let inside: boolean | undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const holder = withProcessLock("pid-lock", async () => {
      inside = isProcessLocked("pid-lock");
      await gate;
    });
    // Queue a waiter — under the old impl it counted as "locked"
    // before ever executing; under holder-only it does not.
    const waiter = withProcessLock("pid-lock", async () => true);
    await new Promise((r) => setTimeout(r, 20));
    expect(isProcessLocked("pid-lock")).toBe(true); // holder executing
    release();
    await Promise.all([holder, waiter]);
    expect(inside).toBe(true);
    expect(isProcessLocked("pid-lock")).toBe(false);
  });
});
