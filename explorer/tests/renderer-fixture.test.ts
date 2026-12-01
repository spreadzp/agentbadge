/**
 * SLICE-268-07 — renderer fixture tests: static SceneModels exercise
 * the renderer's logic layer (layout join, camera clamps, diff
 * transitions, filters, label templates, edge cases) WITHOUT mount —
 * the unit level under the real reference package (G58 split).
 */
import { describe, expect, it } from "vitest";
import {
  cameraBoundsFor,
  clampPan,
  clampZoom,
  diffScenes,
  filterModel,
  layoutNodes,
  renderLabelTemplate,
} from "../lib/iso";
import {
  fixtureCameraScene,
  fixtureModelA,
  fixtureModelB,
  fixturePositions,
} from "./fixtures/scene";

describe("layout join — bindingKey ↔ curated slots", () => {
  it("bound nodes take slot positions; unbound take fallback ring", () => {
    const layout = layoutNodes(fixtureModelA().nodes, fixturePositions);
    expect(layout.get("n:a")).toMatchObject({
      x: -160,
      y: -60,
      bound: "slot",
      slotId: "slot-a",
    });
    expect(layout.get("n:b")).toMatchObject({
      x: 160,
      y: -60,
      bound: "slot",
    });
    // ghost has a bindingKey that matches no slot → fallback, declared
    expect(layout.get("n:ghost")?.bound).toBe("fallback");
    // loose has no bindingKey at all → fallback
    expect(layout.get("n:loose")?.bound).toBe("fallback");
  });

  it("layout is deterministic — same input → same positions", () => {
    const a = layoutNodes(fixtureModelA().nodes, fixturePositions);
    const b = layoutNodes(fixtureModelA().nodes, fixturePositions);
    expect([...a.entries()]).toEqual([...b.entries()]);
  });

  it("no package positions → every node falls back, none hidden", () => {
    const layout = layoutNodes(fixtureModelA().nodes, undefined);
    for (const n of fixtureModelA().nodes) {
      expect(layout.get(n.nodeId)?.bound).toBe("fallback");
    }
    expect(layout.size).toBe(4);
  });
});

describe("camera — package-declared bounds clamp everything", () => {
  const bounds = cameraBoundsFor(fixtureCameraScene);

  it("pan/zoom clamp to the package camera", () => {
    expect(bounds.zoomMin).toBe(0.5);
    expect(bounds.zoomMax).toBe(2);
    expect(clampZoom(9, bounds)).toBe(2);
    expect(clampZoom(0.01, bounds)).toBe(0.5);
    expect(clampPan({ x: 9999, y: -9999 }, bounds)).toEqual({
      x: 200,
      y: -150,
    });
  });

  it("missing camera → safe defaults (nothing can spray)", () => {
    const d = cameraBoundsFor(undefined);
    expect(d.zoomMin).toBe(0.5);
    expect(d.panMinX).toBeLessThan(0);
    expect(d.panMaxX).toBeGreaterThan(0);
  });
});

describe("diffScenes — transitions only between confirmed models", () => {
  it("added/removed/moved sets from A→B", () => {
    const t = diffScenes(fixtureModelA(), fixtureModelB());
    expect(t.addedNodes).toEqual(["n:new"]);
    expect(t.removedNodes).toEqual(["n:ghost"]);
    expect(t.movedAssets).toEqual([
      { assetId: "a:batch", fromHost: "n:a", toHost: "n:b" },
    ]);
    expect(t.removedAssets).toEqual([]);
  });

  it("undefined prev → everything added (first confirmed paint)", () => {
    const t = diffScenes(undefined, fixtureModelA());
    expect(t.addedNodes.sort()).toEqual(
      ["n:a", "n:b", "n:ghost", "n:loose"].sort(),
    );
    expect(t.addedAssets).toEqual(["a:batch"]);
  });
});

describe("filterModel — display-only subset, orphans drop", () => {
  const m = fixtureModelA();

  it("type filter keeps only those types; edges to filtered nodes drop", () => {
    const f = filterModel(m, {
      nodeTypes: new Set(["process", "hub"]),
      query: "",
    });
    expect(f.nodes.map((n) => n.nodeId).sort()).toEqual(["n:a", "n:b"]);
    // e:b-ghost loses its anchor → dropped (not drawn orphaned)
    expect(f.edges.map((e) => e.edgeId)).toEqual(["e:a-b"]);
    // asset host n:a kept → asset survives
    expect(f.assets).toHaveLength(1);
  });

  it("query matches label/id/bindingKey case-insensitively", () => {
    const f = filterModel(m, {
      nodeTypes: new Set(),
      query: "GHOST",
    });
    expect(f.nodes.map((n) => n.nodeId)).toEqual(["n:ghost"]);
    // host gone → hosted asset drops too
    expect(f.assets).toHaveLength(0);
  });

  it("input model is never mutated", () => {
    const before = JSON.stringify(m);
    filterModel(m, { nodeTypes: new Set(["process"]), query: "zzz" });
    expect(JSON.stringify(m)).toBe(before);
  });
});

describe("label templates + entity identity (selection contract)", () => {
  it("{label}/{slotId} render; missing key → empty slotId", () => {
    const n = fixtureModelA().nodes[0]!;
    expect(renderLabelTemplate("{label} @ {slotId}", n)).toBe(
      "Fixture process A @ slot-a",
    );
    const loose = fixtureModelA().nodes[3]!;
    expect(renderLabelTemplate("{label} @ {slotId}", loose)).toBe(
      "Fixture loose step @ ",
    );
  });

  it("every fixture entity carries a sourceRef — selection resolves canonical identity", () => {
    const m = fixtureModelA();
    for (const e of [...m.nodes, ...m.edges, ...m.assets]) {
      expect(e.sourceRef.type).toBe("fixture");
      expect(e.sourceRef.id.length).toBeGreaterThan(0);
    }
  });
});
