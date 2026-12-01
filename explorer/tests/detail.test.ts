/**
 * SLICE-268-05 — detail surface logic: replay determinism (G23),
 * detail→scene transform (per-entity sourceRef), advisory flag
 * explanations (honest copy, never a verdict).
 */
import { describe, expect, it } from "vitest";
import { detailToScene } from "../lib/detail-scene";
import { explainFlag } from "../lib/advisory";
import {
  clampCursor,
  maxCursor,
  replayState,
} from "../lib/replay";
import { SceneModelSchema } from "../lib/scene-model";
import type {
  ExplorerProcessDetail,
  ExplorerStep,
  ExplorerTimelineEntry,
} from "../lib/contract";

const tl = (ordinal: number, kind: string, stepRef?: string): ExplorerTimelineEntry => ({
  ordinal,
  kind,
  ts: `2026-11-08T15:27:${String(ordinal).padStart(2, "0")}.000Z`,
  ...(stepRef ? { stepRef } : {}),
});

const step = (
  stepId: string,
  index: number,
  over: Partial<ExplorerStep> = {},
): ExplorerStep => ({
  stepId,
  index,
  kind: "hop",
  status: "verified",
  ...over,
});

const detail = (
  over: Partial<ExplorerProcessDetail> = {},
): ExplorerProcessDetail => ({
  processId: "proc-1",
  sourceRef: { type: "shipment", id: "shp-1" },
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  status: "COMPLETED",
  trust: {
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "shipment", id: "shp-1" },
    provenanceStatus: "SOURCE_VERIFIED",
    verificationStatus: "ACCEPTED",
  },
  timeline: [
    tl(1, "work_offer"),
    tl(4, "handoff", "hop:0"),
    tl(5, "pay", "hop:0"),
    tl(9, "handoff", "hop:1"),
    tl(12, "verify", "hop:2"),
  ],
  steps: [step("hop:0", 0), step("hop:1", 1), step("hop:2", 2)],
  limits: ["presentation only"],
  ...over,
});

describe("replayState — deterministic position on a fixed timeline", () => {
  const d = detail();

  it("same (timeline, cursor) → same state, always (G23)", () => {
    const a = replayState(d, 2);
    const b = replayState(d, 2);
    expect(a.covered.map((e) => e.ordinal)).toEqual(
      b.covered.map((e) => e.ordinal),
    );
    expect([...a.activeStepIds]).toEqual([...b.activeStepIds]);
  });

  it("coverage is the confirmed prefix only", () => {
    const r = replayState(d, 2);
    expect(r.covered.map((e) => e.ordinal)).toEqual([1, 4, 5]);
    expect([...r.activeStepIds].sort()).toEqual(["hop:0"]);
    expect(r.lastEvent?.ordinal).toBe(5);
  });

  it("cursor clamps to the recorded list — can't over/undershoot", () => {
    expect(clampCursor(-5, d.timeline)).toBe(0);
    expect(clampCursor(999, d.timeline)).toBe(maxCursor(d.timeline));
    const r = replayState(d, 999);
    expect(r.covered.length).toBe(d.timeline.length);
    expect([...r.activeStepIds].sort()).toEqual([
      "hop:0",
      "hop:1",
      "hop:2",
    ]);
  });

  it("empty timeline → empty state, not a crash", () => {
    const r = replayState(detail({ timeline: [] }), 0);
    expect(r.covered).toEqual([]);
    expect(r.activeStepIds.size).toBe(0);
  });
});

describe("detailToScene — steps→nodes by declared index, sourceRef on all", () => {
  it("emits a schema-valid model honoring step index order", () => {
    const d = detail({
      steps: [step("hop:2", 2), step("hop:0", 0), step("hop:1", 1)],
    });
    const s = detailToScene(d);
    expect(SceneModelSchema.safeParse(s.model).success).toBe(true);
    // 268-08: entity ids are index-derived (bounded), ordered by the
    // step's declared index; the real stepId survives in label/sourceRef.
    expect(s.model.nodes.map((n) => n.label)).toEqual([
      "hop:0",
      "hop:1",
      "hop:2",
    ]);
    // sequence edges link consecutive declared indices
    expect(s.model.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      "step:0>step:1",
      "step:1>step:2",
    ]);
  });

  it("every entity has a canonical back-pointer (step sourceRef or derived)", () => {
    const s = detailToScene(detail());
    for (const n of s.model.nodes) {
      expect(n.sourceRef.id).toContain("shp-1");
      expect(n.sourceRef.type).toBe("shipment");
    }
    // step carrying its own sourceRef keeps it verbatim
    const own = detailToScene(
      detail({
        steps: [
          step("hop:0", 0, {
            sourceRef: { type: "hop", id: "hop-canonical-0" },
          }),
        ],
      }),
    );
    expect(own.model.nodes[0]?.sourceRef.id).toBe("hop-canonical-0");
  });

  it("deterministic layout — same input → same positions", () => {
    const a = detailToScene(detail());
    const b = detailToScene(detail());
    expect(a.positions).toEqual(b.positions);
    expect(a.nodeIdFor("hop:0")).toBe("step:0");
  });
});

describe("explainFlag — advisory ≠ verdict", () => {
  it("known flags carry honest explanations", () => {
    for (const f of [
      "tempViolation",
      "gpsAnomaly",
      "counterpartyIssued",
      "missingEvidence",
    ]) {
      const x = explainFlag(f);
      expect(x.title.length).toBeGreaterThan(0);
      expect(x.body.toLowerCase()).toMatch(
        /advisory|provenance|absence|inconclusive|review/,
      );
    }
    // missing evidence is explained as absence, never as failure
    expect(explainFlag("missingEvidence").body).toContain("not failed");
  });

  it("unknown flag → generic honest copy, not silence", () => {
    const x = explainFlag("brandNewFlag2099");
    expect(x.title).toBe("brandNewFlag2099");
    expect(x.body).toContain("not a verdict");
  });
});
