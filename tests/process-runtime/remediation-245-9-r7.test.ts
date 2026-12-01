/**
 * SLICE-245-9 R7 regression tests (EPIC-245): R7 audit findings —
 * route retry reading the wrong payload level, authorizeStart
 * caller/subset/ASCII gaps, pre-insert TOCTOU, sys-id mint bound,
 * initiator-less legacy wedge documentation.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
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
  type DispatchDeps,
} from "../../src/server/lib/process-runtime/dispatch.js";
import {
  systemCommandId,
  systemCommandIdFits,
} from "../../src/server/lib/process-runtime/commands.js";
import { retryStepHandler } from "../../src/server/routes/ops/process-retry.js";
import { buildProcessRuntimeDeps } from "../../src/server/wiring/process-runtime-deps.js";
import { registerDefinition } from "../../src/server/lib/process-runtime/workflows/registry.js";

const CHAIN = 5042002;
const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const VICTIM_B = ("0x" + "cc".repeat(20)) as `0x${string}`;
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

const retryEnvelope = (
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
  actorRef: {
    type: "SYSTEM",
    externalReferences: [
      { namespace: "ops:operator", referenceType: "id", value: "op-1" },
    ],
  },
  issuedAt: new Date(T0).toISOString(),
});

const captureExecutor = (cap: {
  command?: ExecutionCommand;
}): ExecutorPort => ({
  stepTypes: ["test.step"],
  allowsVolatileJournal: true,
  async execute(command) {
    cap.command = command;
    return { status: "DONE", result: { ok: 1 } };
  },
});

function mkDeps(
  over: Partial<DispatchDeps> & { executor?: ExecutorPort } = {},
) {
  const journal = (over.journal ??
    new InMemoryJournalStore()) as InMemoryJournalStore;
  const instances = new Map<string, ProcessInstance>();
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) =>
      id === ROUTE_WF.workflowId && v === ROUTE_WF.version
        ? ROUTE_WF
        : undefined,
    resolveExecutor: () => over.executor ?? captureExecutor({}),
    expectedActor: () => ({ kind: "any" as const, reason: "test" }),
    allowUnconstrainedActor: false,
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    allowVolatileJournal: true,
    runtimeChainId: CHAIN,
    now: () => T0,
    ...over,
  };
  return { deps, journal, instances };
}

const seedRow = async (
  journal: InMemoryJournalStore,
  cmd: ExecutionCommand,
  status: "FAILED" | "PENDING" | "DONE",
) =>
  journal.insert({
    commandId: cmd.commandId,
    processInstanceId: cmd.processInstanceId,
    stepId: cmd.stepId,
    kind: cmd.kind,
    payload: cmd,
    status,
  });

/** The init row + step rows a route-level getProcess needs. */
const seedView = async (
  journal: InMemoryJournalStore,
  pid: string,
  stepRows: { cmd: ExecutionCommand; status: "FAILED" | "PENDING" | "DONE" }[],
) => {
  await journal.insert({
    commandId: `init:${pid}`,
    processInstanceId: pid,
    stepId: "$init",
    kind: "StartProcess",
    payload: {
      workflowId: "route-wf",
      version: "1.0.0",
      initiator: walletActor(CLIENT),
    },
    status: "DONE",
  });
  for (const { cmd, status } of stepRows) await seedRow(journal, cmd, status);
};

const mkApp = (journal: InMemoryJournalStore, deps: DispatchDeps) => {
  const app = new Hono();
  app.post(
    "/ops/processes/:id/steps/:stepId/retry",
    retryStepHandler(
      () => journal,
      () => deps,
    ),
  );
  return app;
};

// ── R7 H-1: the route mints root-pointing retries with real ordinals ──
describe("R7 H-1: retry route resolves retryOf at payload.payload level", () => {
  const PID = "proc-r7";

  it("retry after a failed retry mints :1 targeting the ROOT", async () => {
    const cap: { command?: ExecutionCommand } = {};
    const { deps, journal, instances } = mkDeps({
      executor: captureExecutor(cap),
    });
    instances.set(PID, mkInstance({ id: PID }));
    const original = mkCmd({ processInstanceId: PID });
    const r0 = retryEnvelope(PID, "settle", 0, original.commandId);
    await seedView(journal, PID, [
      { cmd: original, status: "FAILED" },
      { cmd: r0, status: "FAILED" },
    ]);
    const res = await mkApp(journal, deps).request(
      `/ops/processes/${PID}/steps/settle/retry`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { commandId: string; status: string };
    // R7: occurrence counts ALL RetryStep rows (1 exists) → :1, not
    // the R6 bug's :0-replay-forever.
    expect(body.commandId).toBe(
      systemCommandId("RetryStep", PID, "settle", 1),
    );
    expect(body.status).toBe("DONE");
    // The minted row's retryOf targets the ROOT failure (resolved at
    // payload.payload.retryOf), not the failed retry envelope.
    const rows = (await journal.listByInstance(PID, { limit: 100 })).filter(
      (h) => h.commandId === body.commandId,
    );
    const minted = rows[0]?.payload as ExecutionCommand | undefined;
    expect(
      (minted?.payload as { retryOf?: string } | undefined)?.retryOf,
    ).toBe(original.commandId);
    // And the kernel executed the original verified command.
    expect(cap.command?.commandId).toBe(original.commandId);
  });

  it("a recovered step 409s — the newest FAILED row is followed by DONE", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set(PID, mkInstance({ id: PID }));
    const original = mkCmd({ processInstanceId: PID });
    const r0 = retryEnvelope(PID, "settle", 0, original.commandId);
    await seedView(journal, PID, [
      { cmd: original, status: "FAILED" },
      { cmd: r0, status: "DONE" },
    ]);
    const res = await mkApp(journal, deps).request(
      `/ops/processes/${PID}/steps/settle/retry`,
      { method: "POST" },
    );
    expect(res.status).toBe(409);
  });

  it("a live retry row 409s — no stacked PENDING retries", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set(PID, mkInstance({ id: PID }));
    const original = mkCmd({ processInstanceId: PID });
    const live = retryEnvelope(PID, "settle", 0, original.commandId);
    await seedView(journal, PID, [
      { cmd: original, status: "FAILED" },
      { cmd: live, status: "PENDING" },
    ]);
    const res = await mkApp(journal, deps).request(
      `/ops/processes/${PID}/steps/settle/retry`,
      { method: "POST" },
    );
    expect(res.status).toBe(409);
    const rows = await journal.listByInstance(PID, { limit: 100 });
    expect(rows.filter((h) => h.kind === "RetryStep").length).toBe(1);
  });

  it("no FAILED row → 409, and nothing is minted", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set(PID, mkInstance({ id: PID }));
    await seedView(journal, PID, []);
    const res = await mkApp(journal, deps).request(
      `/ops/processes/${PID}/steps/settle/retry`,
      { method: "POST" },
    );
    expect(res.status).toBe(409);
    const rows = await journal.listByInstance(PID, { limit: 100 });
    expect(rows.filter((h) => h.kind === "RetryStep").length).toBe(0);
  });

});

// ── R7 M-3: pre-insert gate + insert are one locked critical section ──
describe("R7 M-3: parallel same-step dispatches land exactly one row", () => {
  it("8 racing dispatches → 1 DONE, 7 DENIED, 1 journal row", async () => {
    const { deps, journal, instances } = mkDeps();
    instances.set("proc-1", mkInstance());
    const results = await Promise.all(
      Array.from({ length: 8 }, () => dispatch(mkCmd(), deps)),
    );
    expect(results.filter((r) => r.status === "DONE").length).toBe(1);
    expect(results.filter((r) => r.status === "DENIED").length).toBe(7);
    const rows = await journal.listByInstance("proc-1", { limit: 100 });
    expect(rows.filter((h) => h.stepId === "settle").length).toBe(1);
  });
});

// ── R7 M-1: authorizeStart caller/subset/ASCII contracts ────────────
describe("R7 M-1: supply-chain authorizeStart binds caller ⊆ initiator", () => {
  const start = (over: Record<string, unknown>) =>
    buildProcessRuntimeDeps().authorizeStart!({
      workflowId: "supply-chain",
      version: "1.0.0-h1",
      processInstanceId: "sc:shp-z",
      context: { shipmentId: "shp-z" },
      initiator: walletActor(CLIENT),
      ...over,
    } as never);

  it("missing caller → CALLER_REQUIRED (no silent skip)", () => {
    const r = start({});
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("CALLER_REQUIRED");
  });

  it("initiator [A,B] vs caller [A] → CALLER_INITIATOR_MISMATCH (subset)", () => {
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
            namespace: `eip155:${CHAIN}`,
            referenceType: "wallet",
            value: VICTIM_B,
          },
        ],
      },
      caller: walletActor(CLIENT),
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("CALLER_INITIATOR_MISMATCH");
  });

  it("caller ⊇ initiator wallets → ok", () => {
    const r = start({
      caller: {
        type: "AI_AGENT",
        externalReferences: [
          {
            namespace: `eip155:${CHAIN}`,
            referenceType: "wallet",
            value: CLIENT,
          },
          {
            namespace: `eip155:${CHAIN}`,
            referenceType: "wallet",
            value: VICTIM_B,
          },
        ],
      },
    });
    expect(r.ok).toBe(true);
  });

  it("non-ASCII shipmentId → SHIPMENT_ID_INVALID (no Unicode fold)", () => {
    const r = start({
      caller: walletActor(CLIENT),
      context: { shipmentId: "shp-Ω" },
      processInstanceId: "sc:shp-Ω",
    });
    expect(r.ok).toBe(false);
    expect((r as { code?: string }).code).toBe("SHIPMENT_ID_INVALID");
  });
});

// ── R7 M-5: the sys: mint bound is the real 250-after-prefix bound ──
describe("R7 M-5: systemCommandIdFits bounds the real regex cap", () => {
  it("a fat pid mint overflows → fits() false", () => {
    const mint = systemCommandId(
      "RetryStep",
      "x".repeat(300),
      "settle",
      0,
    );
    expect(systemCommandIdFits(mint)).toBe(false);
  });

  it("a normal mint fits", () => {
    const mint = systemCommandId("RetryStep", "proc-1", "settle", 0);
    expect(systemCommandIdFits(mint)).toBe(true);
  });
});
