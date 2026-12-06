/** SLICE-244-3 §1 golden: snapshot capture manifest (R3-11, A1, A5, A12). */
import { describe, expect, it } from "vitest";

import {
  captureManifest,
  classifyTemporalInconsistency,
  resolveEvaluationAt,
  type SnapshotManifest,
} from "../../src/server/lib/process/evidence-assembler/snapshot-manifest";

const CUTS = {
  shipmentId: "shipment-1",
  hopIndex: 0,
  eventLogHeadSeq: 42,
  ingestWatermarkSeq: 1395n,
  registryVersion: 7n,
  policyDigest: "0xpol icy" as never as string,
  assemblerVersion: "assembler/1",
  configVersion: "config/1",
};
const EVAL_AT = "2026-12-02T15:00:00.000Z";

describe("captureManifest", () => {
  it("commits exactly the spec fields — capturedAt/capturedBy never enter the commitment", () => {
    const m = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    expect(Object.keys(m).sort()).toEqual([
      "assemblerVersion", "configVersion", "evaluationAt", "eventLogHeadSeq",
      "hopIndex", "ingestWatermarkSeq", "manifestDigest", "policyDigest",
      "registryVersion", "shipmentId",
    ].sort());
  });

  it("manifestDigest is bit-for-bit stable for identical inputs and keccak-shaped", () => {
    const a = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    const b = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    expect(a.manifestDigest).toBe(b.manifestDigest);
    expect(a.manifestDigest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("any cut difference changes the digest — watermark, registryVersion, evaluationAt are committed", () => {
    const base = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    const diffWatermark = captureManifest({ ...CUTS, ingestWatermarkSeq: 1396n, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    const diffEval = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: "2026-12-02T15:00:01.000Z" });
    const diffRegistry = captureManifest({ ...CUTS, registryVersion: 8n, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    for (const m of [diffWatermark, diffEval, diffRegistry]) {
      expect(m.manifestDigest).not.toBe(base.manifestDigest);
    }
  });

  it("field ordering inside the object never affects the digest (JCS canonicalization)", () => {
    const a = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });
    const reordered = captureManifest({ evaluationAt: EVAL_AT, ...CUTS, policyDigest: "0xabc" });
    expect(a.manifestDigest).toBe(reordered.manifestDigest);
  });
});

describe("resolveEvaluationAt — retry reuse / refresh new / monotone (test 14)", () => {
  const prior: SnapshotManifest = captureManifest({ ...CUTS, policyDigest: "0xabc", evaluationAt: EVAL_AT });

  it("same-evaluation retry reuses the persisted evaluationAt exactly", () => {
    const r = resolveEvaluationAt({ prior, now: "2026-12-02T16:00:00.000Z", retry: true });
    expect(r).toBe(EVAL_AT);
  });

  it("refresh assigns the fresh now", () => {
    const r = resolveEvaluationAt({ prior, now: "2026-12-02T16:00:00.000Z", retry: false });
    expect(r).toBe("2026-12-02T16:00:00.000Z");
  });

  it("monotonicity: refresh evaluationAt may not go backwards per shipment/hop", () => {
    expect(() =>
      resolveEvaluationAt({ prior, now: "2026-12-02T14:00:00.000Z", retry: false }),
    ).toThrow(/monoton|backward|earlier/i);
  });

  it("no prior: evaluationAt is the injected now — never a hidden wall clock", () => {
    expect(resolveEvaluationAt({ now: EVAL_AT, retry: false })).toBe(EVAL_AT);
  });
});

describe("classifyTemporalInconsistency (A12)", () => {
  it("visible ts beyond evaluationAt within node-skew bound → retryable abort", () => {
    expect(classifyTemporalInconsistency({ skewMs: 2_000, nodeSkewBoundMs: 5_000 }))
      .toEqual({ kind: "retryable_abort" });
  });
  it("skew beyond the bound → terminal ops error requiring operator intervention", () => {
    expect(classifyTemporalInconsistency({ skewMs: 6_000, nodeSkewBoundMs: 5_000 }))
      .toEqual({ kind: "terminal_ops_error" });
  });
  it("boundary exact: skew equal to the bound is still retryable (inclusive)", () => {
    expect(classifyTemporalInconsistency({ skewMs: 5_000, nodeSkewBoundMs: 5_000 }))
      .toEqual({ kind: "retryable_abort" });
  });
  it("no positive skew → no inconsistency", () => {
    expect(classifyTemporalInconsistency({ skewMs: 0, nodeSkewBoundMs: 5_000 }))
      .toEqual({ kind: "none" });
    expect(classifyTemporalInconsistency({ skewMs: -100, nodeSkewBoundMs: 5_000 }))
      .toEqual({ kind: "none" });
  });
});
