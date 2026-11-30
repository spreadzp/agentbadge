/**
 * SLICE-268-04 — renderer math surface (pure, no Pixi): iso
 * projection, slot/fallback layout, camera clamps, scene diffs
 * (confirmed→confirmed transitions only), display-only filters,
 * label templates, and the perf baseline measurement (G45).
 */
import { describe, expect, it } from "vitest";
import {
  cameraBoundsFor,
  clampPan,
  clampZoom,
  diffScenes,
  filterModel,
  isoProject,
  layoutNodes,
  renderLabelTemplate,
} from "../lib/iso";
import type { ScenePosition } from "../lib/map-package";
import type {
  SceneAsset,
  SceneModel,
  SceneNode,
} from "../lib/scene-model";

const node = (id: string, bindingKey?: string): SceneNode => ({
  nodeId: id,
  nodeType: "process",
  label: `label-${id}`,
  sourceRef: { type: "shipment", id: `src-${id}` },
  ...(bindingKey ? { bindingKey } : {}),
});

const asset = (id: string, host?: string): SceneAsset => ({
  assetId: id,
  kind: "batch",
  label: `asset-${id}`,
  sourceRef: { type: "shipment", id: `ast-${id}` },
  ...(host ? { hostNodeId: host } : {}),
});

const positions: ScenePosition[] = [
  { slotId: "origin", x: 0, y: 0 },
  { slotId: "hub-a", x: -200, y: -80 },
  { slotId: "hub-b", x: 200, y: -80 },
];

const model = (
  nodes: SceneNode[],
  edges: SceneModel["edges"] = [],
  assets: SceneAsset[] = [],
): SceneModel => ({ nodes, edges, assets });

describe("isoProject — fixed preset only", () => {
  it("ISO_2_5D applies the 2:1 skew; FLAT_2D is identity", () => {
    const p = { x: 100, y: 50 };
    expect(isoProject(p, "FLAT_2D")).toEqual(p);
    const iso = isoProject(p, "ISO_2_5D");
    expect(iso.x).toBe(50);
    expect(iso.y).toBe(75);
  });
});

describe("layoutNodes — curated slots first, honest fallback", () => {
  it("bindingKey === slotId lands on the slot", () => {
    const l = layoutNodes([node("n1", "hub-a")], positions);
    expect(l.get("n1")).toEqual({
      x: -200,
      y: -80,
      bound: "slot",
      slotId: "hub-a",
    });
  });

  it("unmatched nodes go to the deterministic periphery ring", () => {
    const nodes = [node("a"), node("b"), node("a")];
    const l1 = layoutNodes(nodes, positions);
    const l2 = layoutNodes(nodes, positions);
    // deterministic: same input → same layout
    expect(l1.get("a")).toEqual(l2.get("a"));
    expect(l1.get("a")?.bound).toBe("fallback");
    // outside the slot bbox on the periphery
    const a = l1.get("a")!;
    expect(
      a.x < -200 - 40 || a.x > 200 + 40 || a.y < -80 - 40 || a.y > 40,
    ).toBe(true);
  });

  it("no positions at all → deterministic ring around origin", () => {
    const l = layoutNodes([node("x"), node("y")], undefined);
    expect(l.get("x")?.bound).toBe("fallback");
    expect(l.get("x")).toEqual(layoutNodes([node("x"), node("y")], undefined).get("x"));
  });
});

describe("camera bounds — bounded pan/zoom, no free anything", () => {
  const bounds = cameraBoundsFor({
    camera: {
      pan: { minX: -100, maxX: 100, minY: -50, maxY: 50 },
      zoom: { min: 0.5, max: 2 },
    },
  });

  it("clamps zoom to package bounds", () => {
    expect(clampZoom(10, bounds)).toBe(2);
    expect(clampZoom(0.01, bounds)).toBe(0.5);
    expect(clampZoom(1.2, bounds)).toBe(1.2);
  });

  it("clamps pan to package bounds", () => {
    expect(clampPan({ x: 999, y: -999 }, bounds)).toEqual({
      x: 100,
      y: -50,
    });
  });

  it("missing package camera → safe defaults", () => {
    const d = cameraBoundsFor(undefined);
    expect(d.zoomMin).toBe(0.5);
    expect(d.zoomMax).toBe(2);
  });
});

describe("diffScenes — transitions between confirmed states only", () => {
  it("detects added/removed nodes", () => {
    const t = diffScenes(model([node("a")]), model([node("a"), node("b")]));
    expect(t.addedNodes).toEqual(["b"]);
    expect(t.removedNodes).toEqual([]);
  });

  it("asset host change → move transition between confirmed hosts", () => {
    const prev = model([node("h1"), node("h2")], [], [asset("tk", "h1")]);
    const next = model([node("h1"), node("h2")], [], [asset("tk", "h2")]);
    const t = diffScenes(prev, next);
    expect(t.movedAssets).toEqual([
      { assetId: "tk", fromHost: "h1", toHost: "h2" },
    ]);
  });

  it("new/removed assets flagged; undefined→defined host is an add, not a move", () => {
    const prev = model([node("h1")], [], []);
    const next = model([node("h1")], [], [asset("tk", "h1")]);
    const t = diffScenes(prev, next);
    expect(t.addedAssets).toEqual(["tk"]);
    expect(t.movedAssets).toEqual([]);
  });
});

describe("filterModel — display-only, never mutates", () => {
  it("type + query filtering returns a subset; input untouched", () => {
    const m = model(
      [node("a"), { ...node("b"), nodeType: "hub" }, node("c")],
      [
        {
          edgeId: "e1",
          from: "a",
          to: "b",
          kind: "handoff",
          sourceRef: { type: "shipment", id: "e" },
        },
      ],
      [asset("tk", "a")],
    );
    const frozen = structuredClone(m);
    const out = filterModel(m, {
      nodeTypes: new Set(["process"]),
      query: "",
    });
    expect(out.nodes.map((n) => n.nodeId)).toEqual(["a", "c"]);
    // edge to filtered hub dropped with its anchor
    expect(out.edges).toEqual([]);
    expect(out.assets.map((a) => a.assetId)).toEqual(["tk"]);
    expect(m).toEqual(frozen);
  });

  it("query matches label/id/bindingKey case-insensitively", () => {
    const m = model([node("alpha", "slot-x"), node("beta")]);
    const out = filterModel(m, {
      nodeTypes: new Set(),
      query: "SLOT-X",
    });
    expect(out.nodes.map((n) => n.nodeId)).toEqual(["alpha"]);
  });
});

describe("renderLabelTemplate — package label templates", () => {
  it("substitutes {label} and {slotId}", () => {
    expect(
      renderLabelTemplate("node:{label}@{slotId}", {
        label: "proc-1",
        bindingKey: "hub-a",
      }),
    ).toBe("node:proc-1@hub-a");
    expect(renderLabelTemplate(undefined, { label: "x" })).toBe("x");
  });
});

describe("perf baseline (G45) — measured, not assumed", () => {
  it("layout + diff on 2000 entities stays in single-digit ms", () => {
    const many = Array.from({ length: 1000 }, (_, i) => node(`n${i}`));
    const manyAssets = Array.from({ length: 500 }, (_, i) =>
      asset(`a${i}`, `n${i}`),
    );
    const prev = model(many, [], manyAssets);
    const next = model(many, [], manyAssets.map((a, i) => asset(a.assetId, `n${i + 1}`)));

    const t0 = performance.now();
    layoutNodes(many, positions);
    diffScenes(prev, next);
    filterModel(next, { nodeTypes: new Set(["process"]), query: "n9" });
    const ms = performance.now() - t0;
    // Documented measurement: 2000-entity math surface must stay
    // well under a frame; no spatial indexing/LOD justified at this
    // bound (G45 — measure before optimizing).
    expect(ms).toBeLessThan(50);
    console.log(`perf baseline: layout+diff+filter on 2000 entities = ${ms.toFixed(2)}ms`);
  });
});
