/** SLICE-244-3 §3 golden boundaries: custody windows (A3). */
import { describe, expect, it } from "vitest";

import {
  assertMonotonicBoundaries,
  attributeBySeq,
  custodyWindow,
  CustodyWindowError,
  insideWindow,
} from "../../src/server/lib/process/evidence-assembler/custody-windows";

const h = (eventSeq: number, serverAppendAt: string) => ({ eventSeq, serverAppendAt });
const EVAL = "2026-12-02T15:00:00.000Z";

describe("custody windows", () => {
  it("completed hop is half-open [handoff_i, handoff_{i+1}) at exact boundaries", () => {
    const w = custodyWindow({
      kind: "completed",
      handoff: h(1, "2026-12-02T10:00:00.000Z"),
      nextHandoff: h(2, "2026-12-02T12:00:00.000Z"),
      evaluationAt: EVAL,
    });
    expect(insideWindow(w, "2026-12-02T10:00:00.000Z")).toBe(true);
    expect(insideWindow(w, "2026-12-02T12:00:00.000Z")).toBe(false);
    expect(insideWindow(w, "2026-12-02T09:59:59.999Z")).toBe(false);
    expect(insideWindow(w, "2026-12-02T11:59:59.999Z")).toBe(true);
  });

  it("pre-settlement and final hops close at evaluationAt exclusive", () => {
    for (const kind of ["pre-settlement", "final"] as const) {
      const w = custodyWindow({ kind, handoff: h(1, "2026-12-02T10:00:00.000Z"), evaluationAt: EVAL });
      expect(insideWindow(w, EVAL)).toBe(false);
      expect(insideWindow(w, "2026-12-02T14:59:59.999Z")).toBe(true);
    }
  });

  it("equal-ts handoffs: earlier window is empty, measurement attributes to later hop by seq", () => {
    const boundaries = [h(1, "2026-12-02T10:00:00.000Z"), h(2, "2026-12-02T10:00:00.000Z")];
    const owner = attributeBySeq({ boundaries, evaluationAt: EVAL, measuredAt: "2026-12-02T10:00:00.000Z" });
    expect(owner).toBe(1);
  });

  it("strictly-increasing case attributes to the correct earlier hop", () => {
    const boundaries = [h(1, "2026-12-02T10:00:00.000Z"), h(2, "2026-12-02T12:00:00.000Z")];
    expect(attributeBySeq({ boundaries, evaluationAt: EVAL, measuredAt: "2026-12-02T11:00:00.000Z" })).toBe(0);
    expect(attributeBySeq({ boundaries, evaluationAt: EVAL, measuredAt: "2026-12-02T13:00:00.000Z" })).toBe(1);
    expect(attributeBySeq({ boundaries, evaluationAt: EVAL, measuredAt: "2026-12-02T09:00:00.000Z" })).toBe(-1);
  });

  it("decreasing serverAppendAt across seq is a terminal monotonicity violation", () => {
    expect(() =>
      assertMonotonicBoundaries([h(1, "2026-12-02T12:00:00.000Z"), h(2, "2026-12-02T10:00:00.000Z")]),
    ).toThrowError(CustodyWindowError);
    expect(() =>
      assertMonotonicBoundaries([h(1, "2026-12-02T12:00:00.000Z"), h(2, "2026-12-02T10:00:00.000Z")]),
    ).toThrowError(/monotonic|decrease/i);
    // non-decreasing (equal) is NOT a violation — attribution handles it
    expect(() =>
      assertMonotonicBoundaries([h(1, "2026-12-02T10:00:00.000Z"), h(2, "2026-12-02T10:00:00.000Z")]),
    ).not.toThrow();
  });

  it("pay never appears as a boundary input — the window contract has no pay parameter", () => {
    // Structural: custodyWindow accepts only kind/handoff/nextHandoff/evaluationAt.
    // This test documents the A3 rule that payment is not a custody boundary.
    const w = custodyWindow({ kind: "final", handoff: h(5, "2026-12-02T10:00:00.000Z"), evaluationAt: EVAL });
    expect(Object.keys(w).sort()).toEqual(["from", "fromMs", "to", "toMs"]);
  });
});
