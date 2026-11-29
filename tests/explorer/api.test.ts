/**
 * SLICE-267-03 — public Explorer API: registry-gated visibility
 * (G66/G68), structural whitelist (G78), pagination, rate limits,
 * error semantics (NOT_FOUND vs PROCESS_HIDDEN vs unavailable),
 * SnapshotMeta on every response (D-266-31), ETag/304.
 */

import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createExplorerApiRoutes } from "../../src/server/routes/explorer/explorer-api";
import { createPublicationRegistry } from "../../src/server/lib/explorer/registry";
import { ExplorerReadError } from "../../src/server/lib/explorer/source";
import type { ExplorerProcessRead } from "../../src/server/lib/explorer/source";
import { ExplorerProcessDetailSchema } from "../../src/server/lib/explorer/contract";
import type { PublicationEntry } from "../../src/server/lib/explorer/view";
import type { PublicationRegistry } from "../../src/server/lib/explorer/registry";

const ISO = "2026-11-29T00:00:00.000Z";

const entry = (id: string, sourceType: "shipment" | "process-demo-task", order: number, visible = true): PublicationEntry => ({
  processId: id,
  sourceType,
  order,
  publishedAt: ISO,
  visible,
});

const detailFor = (id: string, type: string) =>
  ExplorerProcessDetailSchema.parse({
    processId: id,
    sourceRef: { type, id },
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    status: "completed",
    trust: {
      reality: "PHYSICAL",
      environment: "TESTNET",
      operatingMode: "LIVE",
      sourceRef: { type, id },
      provenanceStatus: "ASSERTED",
      verificationStatus: "ADVISORY_ONLY",
    },
    timeline: [
      { ordinal: 1, kind: "work_offer", ts: ISO },
      { ordinal: 2, kind: "handoff", ts: ISO, stepRef: "hop:0" },
      { ordinal: 3, kind: "pay", ts: ISO, stepRef: "hop:0" },
    ],
    steps: [
      { stepId: "hop:0", index: 0, kind: "hop", status: "paid" },
    ],
    limits: ["advisory only"],
  });

/** readProcess stub — echoes a contract-valid detail per entry. */
const stubRead =
  (failFor: string[] = []) =>
  async (e: { processId: string; sourceType: string }): Promise<ExplorerProcessRead> => {
    if (failFor.includes(e.processId)) {
      throw new ExplorerReadError("DATA_UNAVAILABLE", "boom");
    }
    return {
      detail: detailFor(e.processId, e.sourceType),
      snapshot: {
        snapshotVersion: "ledger:42",
        generatedAt: ISO,
        consistency: "CONSISTENT",
        appliedThroughSeq: "42",
      },
    };
  };

const makeApp = (
  registry: PublicationRegistry,
  readProcess: NonNullable<
    Parameters<typeof createExplorerApiRoutes>[0]
  >["readProcess"] = stubRead(),
  max?: number,
) => {
  const app = new Hono();
  app.route(
    "/",
    createExplorerApiRoutes({
      registry,
      readProcess,
      explorerRateLimitMax: max,
      now: () => Date.parse(ISO),
    }),
  );
  return app;
};

const REG = () =>
  createPublicationRegistry([
    entry("ship-1", "shipment", 0),
    entry("task-1", "process-demo-task", 1),
    entry("gone-1", "shipment", 2, false),
  ]);

describe("worlds + maps", () => {
  it("GET /worlds → cards + snapshot", async () => {
    const res = await makeApp(REG()).request("/api/explorer/worlds");
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.worlds[0].worldViewId).toBe("live-world");
    expect(j.snapshot.snapshotVersion).toMatch(/^registry:/);
    expect(j.snapshot.consistency).toBe("CONSISTENT");
    expect(res.headers.get("etag")).toMatch(/^"xplr-/);
  });

  it("GET /worlds/:id → world + maps; unknown/malformed → 404/400", async () => {
    const app = makeApp(REG());
    const ok = await app.request("/api/explorer/worlds/live-world");
    expect(ok.status).toBe(200);
    const j = await ok.json();
    expect(j.maps).toHaveLength(2);
    expect((await app.request("/api/explorer/worlds/nope")).status).toBe(404);
    const bad = await app.request("/api/explorer/worlds/bad%20id");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("INVALID_ID");
  });

  it("GET /maps/:id → descriptor; unknown → 404 NOT_FOUND", async () => {
    const app = makeApp(REG());
    const ok = await app.request("/api/explorer/maps/pof-map");
    expect(ok.status).toBe(200);
    const j = await ok.json();
    expect(j.map.ref.mapId).toBe("pof-map");
    expect(j.map.coordinateSpace.type).toBe("SCHEMATIC");
    const no = await app.request("/api/explorer/maps/nope");
    expect(no.status).toBe(404);
    expect((await no.json()).error.code).toBe("NOT_FOUND");
  });
});

describe("maps/:id/processes — allowlist projection", () => {
  it("pof-map serves shipment cards only; dev-pipeline serves demo", async () => {
    const app = makeApp(REG());
    const pof = await app.request("/api/explorer/maps/pof-map/processes");
    const pj = await pof.json();
    expect(pj.processes.map((p: { processId: string }) => p.processId)).toEqual([
      "ship-1",
    ]);
    const dev = await app.request(
      "/api/explorer/maps/dev-pipeline-map/processes",
    );
    const dj = await dev.json();
    expect(dj.processes[0].processId).toBe("task-1");
    expect(dj.processes[0].sourceRef.type).toBe("process-demo-task");
  });

  it("paginates: limit=1 → nextCursor offset", async () => {
    const reg = createPublicationRegistry([
      entry("s0", "shipment", 0),
      entry("s1", "shipment", 1),
      entry("s2", "shipment", 2),
    ]);
    const app = makeApp(reg);
    const p1 = await app.request("/api/explorer/maps/pof-map/processes?limit=1");
    const j1 = await p1.json();
    expect(j1.processes).toHaveLength(1);
    expect(j1.nextCursor).toBe("1");
    const p2 = await app.request(
      `/api/explorer/maps/pof-map/processes?limit=1&cursor=${j1.nextCursor}`,
    );
    const j2 = await p2.json();
    expect(j2.processes[0].processId).toBe("s1");
    expect(j2.nextCursor).toBe("2");
  });

  it("empty registry → NO_PUBLIC_PROCESSES; no matching → EMPTY_WORLD", async () => {
    const empty = makeApp(createPublicationRegistry([]));
    const j1 = await (
      await empty.request("/api/explorer/maps/pof-map/processes")
    ).json();
    expect(j1.state).toBe("NO_PUBLIC_PROCESSES");
    const demoOnly = makeApp(
      createPublicationRegistry([entry("t1", "process-demo-task", 0)]),
    );
    const j2 = await (
      await demoOnly.request("/api/explorer/maps/pof-map/processes")
    ).json();
    expect(j2.state).toBe("EMPTY_WORLD");
    expect(j2.processes).toEqual([]);
  });

  it("unreadable published card → unavailableProcessIds + DEGRADED", async () => {
    const app = makeApp(REG(), stubRead(["ship-1"]));
    const j = await (
      await app.request("/api/explorer/maps/pof-map/processes")
    ).json();
    expect(j.processes).toEqual([]);
    expect(j.unavailableProcessIds).toEqual(["ship-1"]);
    expect(j.snapshot.consistency).toBe("DEGRADED");
  });
});

describe("processes/:id — registry gating + errors", () => {
  it("never-registered → NOT_FOUND, withdrawn → PROCESS_HIDDEN (G68)", async () => {
    const app = makeApp(REG());
    const nf = await app.request("/api/explorer/processes/never");
    expect(nf.status).toBe(404);
    expect((await nf.json()).error.code).toBe("NOT_FOUND");
    const hid = await app.request("/api/explorer/processes/gone-1");
    expect(hid.status).toBe(404);
    expect((await hid.json()).error.code).toBe("PROCESS_HIDDEN");
  });

  it("source failures map honestly: 503 vs 404", async () => {
    for (const [code, want, http] of [
      ["SOURCE_UNAVAILABLE", "SOURCE_UNAVAILABLE", 503],
      ["DATA_UNAVAILABLE", "DATA_UNAVAILABLE", 503],
      ["NO_REPLAY_AVAILABLE", "NOT_FOUND", 404],
      ["NOT_FOUND", "NOT_FOUND", 404],
    ] as const) {
      const app = makeApp(REG(), async () => {
        throw new ExplorerReadError(code, "x");
      });
      const res = await app.request("/api/explorer/processes/ship-1");
      expect(res.status).toBe(http);
      expect((await res.json()).error.code).toBe(want);
    }
  });

  it("detail is whitelist-clean (G78): no uri/session/operator keys", async () => {
    const app = makeApp(REG());
    const res = await app.request("/api/explorer/processes/ship-1");
    const j = await res.json();
    const keys = new Set<string>();
    JSON.stringify(j, (k, v) => {
      if (k) keys.add(k);
      return v;
    });
    for (const bad of [
      "uri",
      "sessionRef",
      "sessionId",
      "operator",
      "principal",
      "privateKey",
      "payload",
    ]) {
      expect(keys.has(bad)).toBe(false);
    }
    expect(j.process.status).toBe("completed");
    expect(j.snapshot.snapshotVersion).toBe("ledger:42");
  });

  it("malformed id → 400 INVALID_ID before registry", async () => {
    const app = makeApp(REG());
    const res = await app.request("/api/explorer/processes/bad%20id");
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_ID");
  });
});

describe("processes/:id/timeline — ordinal paging", () => {
  it("pages by ordinal cursor; snapshot rides along", async () => {
    const app = makeApp(REG());
    const p1 = await app.request(
      "/api/explorer/processes/ship-1/timeline?limit=2",
    );
    const j1 = await p1.json();
    expect(j1.timeline.map((t: { ordinal: number }) => t.ordinal)).toEqual([
      1, 2,
    ]);
    expect(j1.nextCursor).toBe("3");
    const p2 = await app.request(
      `/api/explorer/processes/ship-1/timeline?cursor=${j1.nextCursor}`,
    );
    const j2 = await p2.json();
    expect(j2.timeline.map((t: { ordinal: number }) => t.ordinal)).toEqual([3]);
    expect(j2.nextCursor).toBeUndefined();
    expect(j2.snapshot.consistency).toBe("CONSISTENT");
  });

  it("unreplayable published stream → 200 NO_REPLAY_AVAILABLE (empty ≠ error)", async () => {
    const app = makeApp(REG(), async () => {
      throw new ExplorerReadError("NO_REPLAY_AVAILABLE", "none");
    });
    const res = await app.request("/api/explorer/processes/ship-1/timeline");
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.state).toBe("NO_REPLAY_AVAILABLE");
    expect(j.timeline).toEqual([]);
  });

  it("invalid limit/cursor → 400 INVALID_PARAM", async () => {
    const app = makeApp(REG());
    const res = await app.request(
      "/api/explorer/processes/ship-1/timeline?limit=abc",
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_PARAM");
  });
});

describe("caching + abuse control", () => {
  it("ETag: If-None-Match → 304", async () => {
    const app = makeApp(REG());
    const first = await app.request("/api/explorer/worlds");
    const etag = first.headers.get("etag")!;
    const second = await app.request("/api/explorer/worlds", {
      headers: { "if-none-match": etag },
    });
    expect(second.status).toBe(304);
  });

  it("rate limit: second burst request → 429", async () => {
    const app = makeApp(REG(), stubRead(), 1);
    expect((await app.request("/api/explorer/worlds")).status).toBe(200);
    expect((await app.request("/api/explorer/worlds")).status).toBe(429);
  });
});
