/**
 * SLICE-267-05 — audit tests on REAL prod payloads + e2e gates.
 *
 * Fixtures are captured canonical responses (2026-11-30,
 * agentbadge.xyz): the privacy checks run against data that
 * actually shipped, not synthetic shapes — the whitelist must hold
 * on real fields (jobId/correlationId/escrowState live in the
 * sources but must never reach the response — D-266-10, G78).
 *
 *   privacy-audit    → adapter output: schema-parse + forbidden-key scan
 *   registry-bypass  → readable-but-unpublished id → 404 end-to-end
 *   perf             → p95 baseline on the bench volume
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
} from "../../src/server/lib/econ-ledger/supply-chain/shipment";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor";
import type { HopSpec } from "../../src/server/lib/econ-ledger/supply-chain/types";
import { ShipmentReplayResponseSchema } from "../../src/server/lib/econ-ledger/supply-chain/replay-types";
import { demoTaskViewSchema } from "../../src/server/lib/process-demo/read-model-contracts";
import { createExplorerApiRoutes } from "../../src/server/routes/explorer/explorer-api";
import { createPublicationRegistry } from "../../src/server/lib/explorer/registry";
import { readExplorerProcess } from "../../src/server/lib/explorer/source";
import { shipmentToExplorer } from "../../src/server/lib/explorer/adapters-shipment";
import { demoTaskToExplorer } from "../../src/server/lib/explorer/adapters-demo";
import { ExplorerProcessDetailSchema } from "../../src/server/lib/explorer/contract";
import type { PublicationEntry } from "../../src/server/lib/explorer/view";

const FIX = (n: string) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"),
  ) as unknown;

/** Fields that exist in the canonical sources but must NEVER reach
 *  the public response — the whitelist is their structural absence. */
const FORBIDDEN_KEYS = [
  "uri", // evidence content link (D-266-10)
  "jobId", // shipment-internal job queue id
  "correlationId", // demo settlement-internal
  "escrowState", // demo settlement-internal
  "sessionRef",
  "sessionId",
  "operator",
  "principal",
  "privateKey",
  "payload",
];

const keysOf = (v: unknown): Set<string> => {
  const keys = new Set<string>();
  JSON.stringify(v, (k, x) => {
    if (k) keys.add(k);
    return x;
  });
  return keys;
};

describe("privacy audit — real prod payloads (G78)", () => {
  it("shipment replay → detail: schema-valid + no private keys", () => {
    const replay = ShipmentReplayResponseSchema.parse(
      FIX("shipment-dogfood.json"),
    );
    expect(replay.hops.length).toBe(3); // real dogfood shape
    // Source DOES carry internal ids the contract must drop.
    expect(keysOf(replay).has("jobId")).toBe(true);
    const detail = ExplorerProcessDetailSchema.parse(
      shipmentToExplorer(replay, "TESTNET"),
    );
    const out = keysOf(detail);
    for (const bad of FORBIDDEN_KEYS) {
      expect(out.has(bad), `leaked key ${bad}`).toBe(false);
    }
    // Spot: status verbatim, limits verbatim from replay.
    expect(detail.status).toBe("completed");
    expect(detail.limits).toEqual(replay.limits);
    expect(detail.timeline).toHaveLength(replay.timeline.length);
  });

  it("demo showcase → detail: schema-valid + no private keys", () => {
    const view = demoTaskViewSchema.parse(
      (FIX("demo-showcase.json") as { showcase: { view: unknown } })
        .showcase.view,
    );
    // Source carries internals (correlationId/escrowState/session-ish).
    expect(keysOf(view).has("correlationId")).toBe(true);
    expect(keysOf(view).has("escrowState")).toBe(true);
    const detail = ExplorerProcessDetailSchema.parse(
      demoTaskToExplorer(view, "TESTNET"),
    );
    const out = keysOf(detail);
    for (const bad of FORBIDDEN_KEYS) {
      expect(out.has(bad), `leaked key ${bad}`).toBe(false);
    }
    expect(detail.status).toBe(view.status);
    expect(detail.reality).toBe("DIGITAL");
    // No person-linkage surface: participant labels are agent/bot
    // identities from the public read model — never legal names.
    for (const p of detail.steps.flatMap((s) => s.participants ?? [])) {
      expect(p.label ?? "").not.toMatch(/\b(mr|mrs|gmbh|ltd|llc|inc)\b/i);
    }
  });

  it("timeline detail: undeclared passthrough keys never leak", () => {
    const view = {
      taskId: "t-wl",
      projectId: "p",
      title: "T",
      status: "done",
      goal: null,
      createdAtMs: 1,
      executions: [],
      verification: {
        state: "pending",
        decision: null,
        reasonCodes: [],
        factors: null,
        snapshot: null,
        decidedAtMs: null,
        signature: null,
        signer: null,
      },
      settlement: { state: "not_funded", obligations: [] },
      economics: {
        estimate: null,
        escrowed: "0",
        settled: "0",
        refunded: "0",
        actualPaid: "0",
        delta: "0",
        deltaPct: "0",
        tokens: {
          input: 0,
          output: 0,
          cachedInput: 0,
          reasoning: 0,
          used: 0,
          estimated: null,
        },
        budgetSignal: "ok",
        overrunReasons: [],
      },
      timeline: [
        {
          at: 1,
          kind: "state",
          source: "system",
          detail: {
            state: "closed",
            secretOperatorNote: "do-not-leak",
            sessionToken: "s3cr3t",
          },
        },
      ],
    };
    const d = demoTaskToExplorer(view as never, "TESTNET");
    const det = d.timeline[0]!.detail!;
    expect(det.state).toBe("closed");
    expect("secretOperatorNote" in det).toBe(false);
    expect("sessionToken" in det).toBe(false);
  });
});

describe("registry bypass — end-to-end (G66/G68)", () => {
  const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
  const CARRIER = ("0x" + "bb".repeat(20)) as `0x${string}`;
  const HOPS: HopSpec[] = [
    {
      receiver: CARRIER,
      amountUsdc: "10",
      what: "pallet-A1",
      where: "factory",
      why: "linehaul",
    },
  ];
  const SID = "shp-audit-1";

  const seededDb = async () => {
    const db = createDatabase({ enabled: false });
    const enabled = { ...db, db: {} as Database["db"] } as Database;
    const deps = { ledger: enabled.econLedger, executor: new InMemoryHopExecutor() };
    await createShipment({ shipmentId: SID, client: CLIENT, hops: HOPS }, deps);
    await acceptShipment(SID, 0, SID, CARRIER, deps);
    await handoffHop(SID, 0, { proofOfDelivery: "p" }, CLIENT, CARRIER, deps, HOPS[0]);
    await settleHop(SID, 0, "10", CLIENT, CARRIER, deps);
    return enabled;
  };

  const entry: PublicationEntry = {
    processId: SID,
    sourceType: "shipment",
    order: 0,
    publishedAt: "2026-11-30T00:00:00.000Z",
    visible: true,
  };

  it("readable-but-unpublished → 404 NOT_FOUND though source is fine", async () => {
    const db = await seededDb();
    // Sanity: the canonical read CAN serve this id — only the gate denies.
    const direct = await readExplorerProcess(
      { processId: SID, sourceType: "shipment" },
      { getDb: () => db },
    );
    expect(direct.detail.processId).toBe(SID);
    const app = new Hono();
    app.route(
      "/",
      createExplorerApiRoutes({
        registry: createPublicationRegistry([]),
        getDb: () => db,
      }),
    );
    const res = await app.request(`/api/explorer/processes/${SID}`);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
  });

  it("published → 200 with real adapted detail + ledger snapshot", async () => {
    const db = await seededDb();
    const app = new Hono();
    app.route(
      "/",
      createExplorerApiRoutes({
        registry: createPublicationRegistry([entry]),
        getDb: () => db,
      }),
    );
    const res = await app.request(`/api/explorer/processes/${SID}`);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.process.sourceRef).toEqual({ type: "shipment", id: SID });
    expect(j.snapshot.snapshotVersion).toMatch(/^ledger:\d+$/);
    expect(j.snapshot.consistency).toBe("CONSISTENT");
    expect(j.snapshot.appliedThroughSeq).toMatch(/^\d+$/);
  });

  it("withdrawn → 404 PROCESS_HIDDEN — same shape, distinct code", async () => {
    const db = await seededDb();
    const app = new Hono();
    app.route(
      "/",
      createExplorerApiRoutes({
        registry: createPublicationRegistry([{ ...entry, visible: false }]),
        getDb: () => db,
      }),
    );
    const res = await app.request(`/api/explorer/processes/${SID}`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.code).toBe("PROCESS_HIDDEN");
    // Only the code differs from NOT_FOUND — the envelope leaks just
    // registry membership (public info), never process existence.
    expect(Object.keys(body.error)).toEqual(["code", "message"]);
  });
});

describe("performance baseline (p95 on bench volume)", () => {
  it("readExplorerProcess on a real-shaped stream: p95 < 500ms", async () => {
    const db = createDatabase({ enabled: false });
    const enabled = { ...db, db: {} as Database["db"] } as Database;
    const deps = {
      ledger: enabled.econLedger,
      executor: new InMemoryHopExecutor(),
    };
    const sid = "shp-bench-1";
    const client = ("0x" + "aa".repeat(20)) as `0x${string}`;
    const carriers = [1, 2, 3].map(
      (i) => ("0x" + String(i).padStart(2, "0").repeat(20)) as `0x${string}`,
    );
    const hops: HopSpec[] = carriers.map((c, i) => ({
      receiver: c,
      amountUsdc: "5",
      what: "pallet",
      where: `w${i}`,
      why: "leg",
    }));
    await createShipment({ shipmentId: sid, client, hops }, deps);
    for (let i = 0; i < hops.length; i++) {
      const next = carriers[i + 1] ?? client;
      await acceptShipment(sid, i, sid, carriers[i]!, deps);
      await handoffHop(sid, i, { proofOfDelivery: `p${i}` }, i === 0 ? client : carriers[i - 1]!, carriers[i]!, deps, hops[i]);
      await settleHop(sid, i, "5", client, carriers[i]!, deps);
      // hop verified by next receiver (client for the last hop).
      await (
        await import(
          "../../src/server/lib/econ-ledger/supply-chain/shipment"
        )
      ).verifyHop(sid, i, "pass", next, carriers[i]!, deps);
    }
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      await readExplorerProcess(
        { processId: sid, sourceType: "shipment" },
        { getDb: () => enabled },
      );
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95) - 1]!;
    // Baseline recorded in AUDIT-267-05.md — bound generous to stay
    // deterministic in CI; the assert is the gate, not the number.
    console.log(`p95 readExplorerProcess (11-event stream): ${p95.toFixed(2)}ms`);
    expect(p95).toBeLessThan(500);
  });
});
