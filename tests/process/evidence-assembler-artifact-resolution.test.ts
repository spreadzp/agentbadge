/** SLICE-244-3 §7/§8 golden: artifact resolution, cause→representation A9,
 *  canonical receipt dedupe (A7), unresolved construction. */
import { describe, expect, it } from "vitest";

import {
  buildUnresolvedEvidence,
  canonicalReceiptSelection,
  resolveRowArtifact,
  subjectAssetRefMatchesBindingScope,
  UNITS_TABLE_V1,
} from "../../src/server/lib/process/evidence-assembler/artifact-resolution";
import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";

const OBS = {
  schema: "measurement-observation/1",
  subjectAssetRef: { type: "ASSET", externalReferences: [{ namespace: "n", referenceType: "serial", value: "a" }] },
  deviceRef: { type: "DEVICE", externalReferences: [{ namespace: "n", referenceType: "eip155:1", value: "0xaaa" }] },
  property: "temperature",
  value: "-2.500",
  unit: "Cel",
  observedAt: "2026-12-02T10:30:00.000Z",
  sequenceNumber: 1,
  signature: "0xsig",
};

function rowBase(overrides: Record<string, unknown> = {}) {
  return {
    ingestId: "mi_1",
    ingestSeq: 10n,
    artifactDigest: "0xdigest1",
    rowProperty: "temperature",
    assessedTrustLevel: "SIGNED_DEVICE",
    receivedAt: "2026-12-02T10:30:01.000Z",
    ...overrides,
  };
}

function artifactResult(obs: object = OBS) {
  return { kind: "found" as const, bytes: jcsCanonical(obs), contentDigest: "0xdigest1" };
}

describe("resolveRowArtifact — closed cause→representation matrix (A9)", () => {
  it("happy path: valid artifact resolves to a measurement candidate", () => {
    const r = resolveRowArtifact({ row: rowBase(), artifact: artifactResult(), requiredUnit: "Cel" });
    expect(r.kind).toBe("measurement");
    if (r.kind === "measurement") expect(r.measurement.value).toBe("-2.500");
  });

  it("digest mismatch: bytes whose contentDigest differs from row digest → unresolved artifact_digest_mismatch", () => {
    const r = resolveRowArtifact({
      row: rowBase(),
      artifact: { kind: "found", bytes: jcsCanonical(OBS), contentDigest: "0xWRONG" },
      requiredUnit: "Cel",
    });
    expect(r).toMatchObject({ kind: "unresolved", reason: "artifact_digest_mismatch" });
  });

  it("bytes missing → unresolved artifact_missing", () => {
    const r = resolveRowArtifact({ row: rowBase(), artifact: { kind: "missing" }, requiredUnit: "Cel" });
    expect(r).toMatchObject({ kind: "unresolved", reason: "artifact_missing" });
  });

  it("unparseable bytes → unresolved artifact_invalid", () => {
    const r = resolveRowArtifact({
      row: rowBase(),
      artifact: { kind: "found", bytes: "{not json", contentDigest: "0xdigest1" },
      requiredUnit: "Cel",
    });
    expect(r).toMatchObject({ kind: "unresolved", reason: "artifact_invalid" });
  });

  it("unsupported schema → unresolved unsupported_schema", () => {
    const r = resolveRowArtifact({
      row: rowBase(),
      artifact: artifactResult({ ...OBS, schema: "something-else/9" }),
      requiredUnit: "Cel",
    });
    expect(r).toMatchObject({ kind: "unresolved", reason: "unsupported_schema" });
  });

  it("property mismatch between artifact and row → unresolved methodology_mismatch", () => {
    const r = resolveRowArtifact({
      row: rowBase({ rowProperty: "humidity" }),
      artifact: artifactResult(),
      requiredUnit: "Cel",
    });
    expect(r).toMatchObject({ kind: "unresolved", reason: "methodology_mismatch" });
  });

  it("unit mismatch against the closed units table → unresolved methodology_mismatch", () => {
    const r = resolveRowArtifact({
      row: rowBase(),
      artifact: artifactResult({ ...OBS, unit: "F" }),
      requiredUnit: "Cel",
    });
    expect(r).toMatchObject({ kind: "unresolved", reason: "methodology_mismatch" });
  });


  it("subject/binding consistency helper: canonical subjectAssetRef equality is exact, mismatch is visible", () => {
    const scopeRef = jcsCanonical(OBS.subjectAssetRef);
    expect(subjectAssetRefMatchesBindingScope({ artifactBytes: jcsCanonical(OBS), scopeRef })).toBe(true);
    const foreign = { ...OBS.subjectAssetRef, externalReferences: [{ namespace: "n", referenceType: "serial", value: "other" }] };
    expect(subjectAssetRefMatchesBindingScope({ artifactBytes: jcsCanonical({ ...OBS, subjectAssetRef: foreign }), scopeRef })).toBe(false);
  });

  it("exactly-once: one row never produces both measurement and unresolved", () => {
    const r = resolveRowArtifact({ row: rowBase(), artifact: artifactResult(), requiredUnit: "Cel" });
    expect(["measurement", "unresolved"].includes(r.kind)).toBe(true);
    expect(r.kind).not.toBe("both");
  });

  it("units table is exactly the closed v1 set; other has no default unit", () => {
    expect(UNITS_TABLE_V1).toEqual({
      temperature: "Cel", weight: "kg", humidity: "%", pressure: "Pa", dimension: "m",
    });
    expect("other" in UNITS_TABLE_V1).toBe(false);
  });
});

describe("canonicalReceiptSelection (A7)", () => {
  it("per digest the lowest-ingestSeq FULLY eligible row wins; failing rows never shadow", () => {
    const rows = [
      { ...rowBase({ ingestId: "mi_fail", ingestSeq: 5n }), eligible: false },
      { ...rowBase({ ingestId: "mi_win", ingestSeq: 9n }), eligible: true },
      { ...rowBase({ ingestId: "mi_later", ingestSeq: 12n }), eligible: true },
    ];
    const winners = canonicalReceiptSelection(rows);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.ingestId).toBe("mi_win");
  });

  it("distinct digests keep independent winners", () => {
    const rows = [
      { ...rowBase({ ingestId: "a", ingestSeq: 5n, artifactDigest: "0x1" }), eligible: true },
      { ...rowBase({ ingestId: "b", ingestSeq: 6n, artifactDigest: "0x2" }), eligible: true },
    ];
    expect(canonicalReceiptSelection(rows)).toHaveLength(2);
  });

  it("digest with NO eligible row yields no winner — silent shadowing impossible", () => {
    const rows = [{ ...rowBase({ ingestSeq: 5n }), eligible: false }];
    expect(canonicalReceiptSelection(rows)).toHaveLength(0);
  });
});

describe("buildUnresolvedEvidence", () => {
  it("unresolvedId deterministic unres:<ingestRowId>:<reason>, deduped by row+reason, sorted", () => {
    const items = buildUnresolvedEvidence([
      { ingestId: "mi_2", ingestSeq: 9n, reason: "artifact_missing", artifactDigest: "0x2", canonicalDeviceRef: "d", rowProperty: "temperature" },
      { ingestId: "mi_1", ingestSeq: 5n, reason: "artifact_invalid", artifactDigest: "0x1", canonicalDeviceRef: "d", rowProperty: "temperature" },
      { ingestId: "mi_1", ingestSeq: 5n, reason: "artifact_invalid", artifactDigest: "0x1", canonicalDeviceRef: "d", rowProperty: "temperature" },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]!.unresolvedId).toBe("unres:mi_1:artifact_invalid");
    expect(items[1]!.unresolvedId).toBe("unres:mi_2:artifact_missing");
    expect(items[0]!.ingestSeq).toBe("5");
  });

  it("reasons are the closed enum only", () => {
    expect(() =>
      buildUnresolvedEvidence([
        { ingestId: "mi_1", ingestSeq: 5n, reason: "bogus" as never, artifactDigest: "0x1", canonicalDeviceRef: "d", rowProperty: "temperature" },
      ]),
    ).toThrow(/reason/);
  });
});
