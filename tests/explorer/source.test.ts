/**
 * SLICE-267-03 — canonical-source read seam: shipment replay →
 * contract + honest snapshot (coverage-compare CONSISTENT/DEGRADED,
 * ledger watermark), demo-task → pdemo watermark + reconcile-driven
 * consistency. Adapters transform verbatim — schema-parsed on real
 * canonical shapes.
 */

import { describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@agentbadge/database";
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
  verifyHop,
} from "../../src/server/lib/econ-ledger/supply-chain/shipment";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor";
import type { HopSpec } from "../../src/server/lib/econ-ledger/supply-chain/types";
import { SHIPMENT_SOURCE } from "../../src/server/lib/econ-ledger/supply-chain/state";
import {
  ExplorerReadError,
  readExplorerProcess,
} from "../../src/server/lib/explorer/source";
import { shipmentToExplorer } from "../../src/server/lib/explorer/adapters-shipment";
import { demoTaskToExplorer } from "../../src/server/lib/explorer/adapters-demo";
import { shipmentReplay } from "../../src/server/lib/econ-ledger/supply-chain/replay";
import { ExplorerProcessDetailSchema } from "../../src/server/lib/explorer/contract";
import type { DemoTaskView } from "../../src/server/lib/process-demo/read-model-contracts";

const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const CARRIER = ("0x" + "bb".repeat(20)) as `0x${string}`;
const WAREHOUSE = ("0x" + "cc".repeat(20)) as `0x${string}`;
const HOPS: HopSpec[] = [
  {
    receiver: CARRIER,
    amountUsdc: "10",
    what: "pallet-A1",
    where: "factory",
    why: "linehaul",
  },
];
const HOPS2: HopSpec[] = [
  HOPS[0]!,
  {
    receiver: WAREHOUSE,
    amountUsdc: "4",
    what: "pallet-A1",
    where: "hub-east",
    why: "crossdock",
  },
];
const SID = "shp-xplr-1";

/** Enabled-path db (in-memory but db !== null). */
const makeDb = () => {
  const db = createDatabase({ enabled: false });
  return { ...db, db: {} as Database["db"] } as Database;
};

/** Per-test shipment id — the module-level replayCache keys by
 *  shipmentId, so tests must not share a stream. */
async function seeded(sid = SID) {
  const db = makeDb();
  const executor = new InMemoryHopExecutor();
  const deps = { ledger: db.econLedger, executor };
  await createShipment(
    { shipmentId: sid, client: CLIENT, hops: HOPS },
    deps,
  );
  await acceptShipment(sid, 0, sid, CARRIER, deps);
  await handoffHop(
    sid,
    0,
    { proofOfDelivery: "pod-0" },
    CLIENT,
    CARRIER,
    deps,
    HOPS[0],
  );
  await settleHop(sid, 0, "10", CLIENT, CARRIER, deps);
  await verifyHop(sid, 0, "pass", CLIENT, CARRIER, deps);
  return db;
}

describe("readExplorerProcess — shipment", () => {
  it("canonical replay → detail + ledger:<W> CONSISTENT snapshot", async () => {
    const db = await seeded();
    const read = await readExplorerProcess(
      { processId: SID, sourceType: "shipment" },
      { getDb: () => db, environment: "TESTNET", now: () => 1_000 },
    );
    const d = ExplorerProcessDetailSchema.parse(read.detail);
    expect(d.reality).toBe("PHYSICAL");
    expect(d.domain).toBe("SUPPLY_CHAIN");
    expect(d.status).toBe("completed");
    expect(d.trust.verificationStatus).toBe("ADVISORY_ONLY");
    expect(d.trust.provenanceStatus).toBe("ASSERTED");
    expect(d.timeline.length).toBeGreaterThanOrEqual(5);
    expect(d.economics?.obligations).toHaveLength(1);
    expect(read.snapshot.snapshotVersion).toMatch(/^ledger:\d+$/);
    expect(read.snapshot.consistency).toBe("CONSISTENT");
    expect(read.snapshot.appliedThroughSeq).toMatch(/^\d+$/);
    expect(read.snapshot.generatedAt).toBe("1970-01-01T00:00:01.000Z");
  });

  it("timeline shortfalls the covered set → honest DEGRADED (G70)", async () => {
    const sid = "shp-xplr-degraded";
    const db = await seeded(sid);
    const ledger = db.econLedger;
    const wrapped = Object.create(ledger, {
      listBySourceId: {
        value: async (
          source: string,
          sourceId: string,
          opts?: { limit?: number; beforeLedgerSeq?: bigint },
        ) => {
          const rows = await ledger.listBySourceId(source, sourceId, opts);
          // The bounded call is replay's own stream read: drop the
          // last row → replay's timeline shortfalls the peeked
          // coverage set → honest DEGRADED, never a false CONSISTENT.
          return opts?.beforeLedgerSeq !== undefined
            ? rows.slice(0, -1)
            : rows;
        },
      },
    });
    const spyDb = { ...db, econLedger: wrapped } as Database;
    const read = await readExplorerProcess(
      { processId: sid, sourceType: "shipment" },
      { getDb: () => spyDb, environment: "TESTNET" },
    );
    expect(read.snapshot.consistency).toBe("DEGRADED");
    expect(read.snapshot.appliedThroughSeq).toMatch(/^\d+$/);
  });

  it("replay pinned at W is immune to stream growth — same W, same data (G62)", async () => {
    const sid = "shp-xplr-g62";
    const db = makeDb();
    const executor = new InMemoryHopExecutor();
    const deps = { ledger: db.econLedger, executor };
    // 2 hops: hop0 fully done, hop1 paid-but-unverified → a canonical
    // fast-forward event is still available (verify of hop1).
    await createShipment(
      { shipmentId: sid, client: CLIENT, hops: HOPS2 },
      deps,
    );
    await acceptShipment(sid, 0, sid, CARRIER, deps);
    await handoffHop(sid, 0, { proofOfDelivery: "pod-0" }, CLIENT, CARRIER, deps, HOPS2[0]);
    await settleHop(sid, 0, "10", CLIENT, CARRIER, deps);
    await verifyHop(sid, 0, "pass", WAREHOUSE, CARRIER, deps);
    await acceptShipment(sid, 1, sid, WAREHOUSE, deps);
    await handoffHop(sid, 1, { proofOfDelivery: "pod-1" }, CARRIER, WAREHOUSE, deps, HOPS2[1]);
    await settleHop(sid, 1, "4", CLIENT, WAREHOUSE, deps);

    const rowsOf = () =>
      db.econLedger
        .listBySourceId(SHIPMENT_SOURCE, sid, {})
        .then((rows) =>
          rows.reduce((max, r) => (r.ledgerSeq > max ? r.ledgerSeq : max), 0n),
        );
    const W = await rowsOf();
    const base = await shipmentReplay(db.econLedger, sid, {
      beforeLedgerSeq: W + 1n,
    });
    expect(base!.status).toBe("in_progress");

    // Fast-forward: canonical verify of hop1 — stream grows past W.
    await verifyHop(sid, 1, "pass", CLIENT, WAREHOUSE, deps);

    const grown = await shipmentReplay(db.econLedger, sid);
    const pinned = await shipmentReplay(db.econLedger, sid, {
      beforeLedgerSeq: W + 1n,
    });
    expect(grown!.status).toBe("completed");
    expect(grown!.timeline.length).toBe(base!.timeline.length + 1);
    // Same W → byte-identical view even after the stream grew (the
    // cache key must include the bound — an unbounded answer is a
    // different snapshot).
    expect(pinned).toEqual(base);
    expect(pinned!.status).toBe("in_progress");

    // Reader-level: after the append the NEXT read pins the new W.
    const read = await readExplorerProcess(
      { processId: sid, sourceType: "shipment" },
      { getDb: () => db, environment: "TESTNET" },
    );
    expect(read.snapshot.appliedThroughSeq).toBe((await rowsOf()).toString());
    expect(read.snapshot.consistency).toBe("CONSISTENT");
  });

  it("empty store → NO_REPLAY_AVAILABLE; disabled db → SOURCE_UNAVAILABLE", async () => {
    const db = makeDb();
    await expect(
      readExplorerProcess(
        { processId: "ghost", sourceType: "shipment" },
        { getDb: () => db },
      ),
    ).rejects.toMatchObject({ code: "NO_REPLAY_AVAILABLE" });
    const disabled = { ...db, db: null } as Database;
    await expect(
      readExplorerProcess(
        { processId: SID, sourceType: "shipment" },
        { getDb: () => disabled },
      ),
    ).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  });

  it("unknown sourceType → DATA_UNAVAILABLE", async () => {
    await expect(
      readExplorerProcess(
        { processId: "x", sourceType: "alien" as never },
        {},
      ),
    ).rejects.toBeInstanceOf(ExplorerReadError);
  });
});

/** Minimal ProcessDemoStores fake — every list empty, one task row. */
function fakeDemoStores(task: Record<string, unknown> | null, obligations: unknown[] = []) {
  const collections = {
    tasks: { getById: async () => task },
    taskEstimates: {
      latestByTask: async () => null,
      listByTask: async () => [],
    },
    executions: { listByTask: async () => [] },
    assignments: { listByTask: async () => [] },
    obligations: { listByTask: async () => obligations },
    verdicts: { listByTask: async () => [] },
    snapshots: { listByTask: async () => [] },
    budgetEvents: { listByTask: async () => [] },
    receipts: { listByObligation: async () => [] },
    evidence: { listByExecution: async () => [] },
    sessions: { listByExecution: async () => [] },
    usage: { listByExecution: async () => [] },
    sliceEstimates: {
      latestByExecution: async () => null,
      listByExecution: async () => [],
    },
    overruns: {
      listByExecution: async () => [],
      latestByExecution: async () => null,
    },
  };
  return { atomic: async (fn: (s: unknown) => unknown) => fn(collections) };
}

const DEMO_TASK = {
  id: "task-xplr-1",
  projectId: "proj",
  title: "Demo",
  status: "in_progress",
  spec: { instructions: { goal: "ship it" } },
  createdAtMs: 1,
};

const demoDeps = (task: Record<string, unknown> | null, obligations: unknown[] = []) =>
  ({
    stores: fakeDemoStores(task, obligations),
  }) as never;

describe("readExplorerProcess — process-demo-task", () => {
  it("canonical task view → detail + pdemo:<ms> CONSISTENT snapshot", async () => {
    const read = await readExplorerProcess(
      { processId: "task-xplr-1", sourceType: "process-demo-task" },
      {
        demoDeps: () => demoDeps(DEMO_TASK),
        environment: "TESTNET",
        now: () => 2_000,
      },
    );
    const d = ExplorerProcessDetailSchema.parse(read.detail);
    expect(d.reality).toBe("DIGITAL");
    expect(d.domain).toBe("DIGITAL_SERVICE");
    expect(d.status).toBe("in_progress");
    expect(d.trust.verificationStatus).toBe("PENDING");
    expect(read.snapshot.snapshotVersion).toMatch(/^pdemo:[0-9a-f]{16}$/);
    expect(read.snapshot.consistency).toBe("CONSISTENT");
    expect(read.snapshot.appliedThroughSeq).toBeUndefined();
  });

  it("reconcile INCONSISTENT obligation → DEGRADED snapshot", async () => {
    const obligation = {
      id: "ob1",
      role: "coder",
      amount: "5",
      currency: "USDC",
      condition: "verified",
      status: "INCONSISTENT",
      jobRef: "j1",
      correlationId: "c1",
      escrowState: "released",
      depositTxHash: null,
      releaseTxHash: null,
      reclaimTxHash: null,
      settledAtMs: null,
    };
    const read = await readExplorerProcess(
      { processId: "task-xplr-1", sourceType: "process-demo-task" },
      { demoDeps: () => demoDeps(DEMO_TASK, [obligation]) },
    );
    expect(read.snapshot.consistency).toBe("DEGRADED");
    expect(read.detail.limits.join(" ")).toContain("INCONSISTENT");
    expect(read.detail.economics?.obligations[0]?.status).toBe("INCONSISTENT");
  });

  it("missing task → NOT_FOUND", async () => {
    await expect(
      readExplorerProcess(
        { processId: "ghost", sourceType: "process-demo-task" },
        { demoDeps: () => demoDeps(null) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("adapters — verbatim mapping", () => {
  it("shipmentToExplorer: ordinals=seq, obligations from hops, flags pass", async () => {
    const db = await seeded();
    const replay = (await shipmentReplay(db.econLedger, SID))!;
    expect(replay).not.toBeNull();
    const d = ExplorerProcessDetailSchema.parse(
      shipmentToExplorer(replay, "TESTNET"),
    );
    expect(d.timeline[0]?.kind).toBe("work_offer");
    expect(d.steps[0]?.stepId).toBe("hop:0");
    expect(d.limits.length).toBeGreaterThanOrEqual(1);
    // whitelist: replay hops carry no `uri` — nothing to strip.
    expect(JSON.stringify(d)).not.toContain('"uri"');
  });

  it("demoTaskToExplorer: verdict 1:1, txRefs only when present", () => {
    const view: DemoTaskView = {
      taskId: "t1",
      projectId: "p",
      title: "T",
      status: "done",
      goal: null,
      createdAtMs: 1,
      executions: [
        {
          executionId: "e1",
          role: "coder",
          agentId: "ag1",
          provider: "claude",
          runtime: null,
          githubIdentity: "bot",
          wallet: "0x" + "ab".repeat(20),
          state: "closed",
          stateReason: null,
          iteration: 1,
          startedAtMs: 1,
          submittedAtMs: 2,
          closedAtMs: 3,
        },
      ],
      verification: {
        state: "accepted",
        decision: "ACCEPTED",
        reasonCodes: [],
        factors: null,
        snapshot: null,
        decidedAtMs: 3,
        signature: "0xsig",
        signer: "0x" + "cd".repeat(20),
      },
      settlement: {
        state: "settled",
        obligations: [
          {
            role: "coder",
            amount: "5",
            currency: "USDC",
            condition: "verified",
            status: "CONFIRMED",
            jobRef: "j1",
            correlationId: "c1",
            escrowState: "released",
            depositTxHash: "0x" + "11".repeat(32),
            releaseTxHash: "0x" + "22".repeat(32),
            reclaimTxHash: null,
            settledAtMs: 3,
          },
        ],
      },
      economics: {
        estimate: null,
        escrowed: "5",
        settled: "5",
        refunded: "0",
        actualPaid: "5",
        delta: "0",
        deltaPct: "0",
        tokens: {
          input: 1,
          output: 2,
          cachedInput: 0,
          reasoning: 0,
          used: 3,
          estimated: null,
        },
        budgetSignal: "ok",
        overrunReasons: [],
      },
      timeline: [
        { at: 1, kind: "assigned", source: "operator" },
        {
          at: 2,
          kind: "evidence",
          source: "github",
          role: "coder",
          detail: { eventKind: "pr_opened", commitSha: "a".repeat(40) },
        },
      ],
    };
    const d = ExplorerProcessDetailSchema.parse(
      demoTaskToExplorer(view, "TESTNET"),
    );
    expect(d.trust.verificationStatus).toBe("ACCEPTED");
    expect(d.trust.verificationDetail).toBe("ACCEPTED");
    const ob = d.economics?.obligations[0];
    expect(ob?.status).toBe("CONFIRMED");
    expect(ob?.txRefs?.release).toBe("0x" + "22".repeat(32));
    // Evidence bound to the unique 'coder' execution step.
    const exec = d.steps.find((s) => s.kind === "execution");
    expect(exec?.evidence?.[0]?.hash).toBe("a".repeat(40));
    expect(exec?.evidence?.[0]?.issuer?.type).toBe("github");
    // Verdict signature lands as a process-level evidence card.
    expect(d.evidence?.some((e) => e.type === "verdict_signature")).toBe(true);
  });
});
