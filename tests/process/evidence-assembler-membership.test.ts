/** SLICE-244-3 §2 golden: authoritative universe membership + candidate partition. */
import { describe, expect, it } from "vitest";

import {
  buildCandidatePartition,
  type CandidateRow,
} from "../../src/server/lib/process/evidence-assembler/membership";
import { InMemoryEvidenceProvider, type RegistrySnapshotBinding } from "../../src/server/lib/process/evidence-assembler/provider";
import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";

const DEVICE_REF = jcsCanonical({ type: "DEVICE", externalReferences: [{ namespace: "n", referenceType: "eip155:1", value: "0xaaa" }] });
const WATERMARK = 100n;

function row(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    ingestId: "mi_1",
    ingestSeq: 10n,
    status: "ACCEPTED",
    canonicalDeviceRef: DEVICE_REF,
    rowProperty: "temperature",
    artifactDigest: "0xaaa",
    observedAt: "2026-12-02T10:30:00.000Z",
    receivedAt: "2026-12-02T10:30:01.000Z",
    signatureVerdict: "VALID",
    bindingVerdict: "VALID",
    temporalVerdict: "VALID",
    assessedTrustLevel: "SIGNED_DEVICE",
    ...overrides,
  };
}

function binding(overrides: Partial<RegistrySnapshotBinding> = {}): RegistrySnapshotBinding {
  return {
    bindingId: "b_1",
    canonicalDeviceRef: DEVICE_REF,
    scopeKind: "shipment",
    scopeRef: "shipment-1",
    validFrom: "2026-12-02T10:00:00.000Z",
    validTo: null,
    registryVersion: 1n,
    ...overrides,
  };
}

const WINDOW = { fromMs: Date.parse("2026-12-02T10:00:00.000Z"), toMs: Date.parse("2026-12-02T12:00:00.000Z") };

function baseArgs(rows: CandidateRow[], bindings: RegistrySnapshotBinding[] = [binding()]) {
  return {
    rows,
    registry: { bindings, revocations: [] },
    requiredProperties: new Set(["temperature"]),
    window: WINDOW,
    shipmentScope: { kind: "shipment" as const, ref: "shipment-1" },
    watermarkSeq: WATERMARK,
  };
}

describe("authoritative universe membership", () => {
  it("row beyond watermark is invisible — not even a candidate", () => {
    const p = buildCandidatePartition(baseArgs([row({ ingestSeq: 101n })]));
    expect(p.included).toEqual([]);
    expect(p.invisible).toHaveLength(1);
  });

  it("row at exactly the watermark is visible", () => {
    const p = buildCandidatePartition(baseArgs([row({ ingestSeq: 100n })]));
    expect(p.included).toHaveLength(1);
  });

  it("REJECTED rows never enter the universe — zero gate power, audit counts only", () => {
    const p = buildCandidatePartition(baseArgs([row({ status: "REJECTED" })]));
    expect(p.included).toEqual([]);
    expect(p.quarantined).toHaveLength(1);
    expect(p.quarantined[0]!.disposition).toBe("quarantined");
  });

  it("signature verdict INVALID at ingest quarantines — assembler never re-verifies", () => {
    const p = buildCandidatePartition(baseArgs([row({ signatureVerdict: "INVALID" })]));
    expect(p.included).toEqual([]);
    expect(p.quarantined[0]?.reason).toMatch(/signature/);
  });

  it("no active binding for the device in this shipment scope → quarantined unbound", () => {
    const p = buildCandidatePartition(baseArgs([row()], []));
    expect(p.included).toEqual([]);
    expect(p.quarantined[0]?.reason).toMatch(/binding/);
  });

  it("binding valid at acceptance but expired before effective measurement time → quarantined", () => {
    const b = binding({ validFrom: "2026-12-02T10:00:00.000Z", validTo: "2026-12-02T10:15:00.000Z" });
    const p = buildCandidatePartition(baseArgs([row()], [b]));
    expect(p.included).toEqual([]);
  });

  it("binding for a DIFFERENT shipment scope does not count as membership", () => {
    const b = binding({ scopeRef: "shipment-2" });
    const p = buildCandidatePartition(baseArgs([row()], [b]));
    expect(p.included).toEqual([]);
  });

  it("non-required property → disposition property_not_required, zero universe power", () => {
    const p = buildCandidatePartition(baseArgs([row({ rowProperty: "humidity" })]));
    expect(p.included).toEqual([]);
    expect(p.propertyNotRequired).toHaveLength(1);
  });

  it("measuredAt outside custody window → disposition outside_window", () => {
    const p = buildCandidatePartition(baseArgs([row({ observedAt: "2026-12-02T13:00:00.000Z" })]));
    expect(p.included).toEqual([]);
    expect(p.outsideWindow).toHaveLength(1);
  });

  it("window boundary exact: from inclusive / to exclusive", () => {
    const inRow = row({ observedAt: "2026-12-02T10:00:00.000Z" });
    const outRow = row({ ingestId: "mi_2", ingestSeq: 11n, artifactDigest: "0xbbb", observedAt: "2026-12-02T12:00:00.000Z" });
    const p = buildCandidatePartition(baseArgs([inRow, outRow]));
    expect(p.included.map((r) => r.row.ingestId)).toEqual(["mi_1"]);
    expect(p.outsideWindow.map((r) => r.row.ingestId)).toEqual(["mi_2"]);
  });

  it("exactly-one disposition invariant across all candidates", () => {
    const rows = [
      row(),
      row({ ingestId: "mi_r", ingestSeq: 12n, artifactDigest: "0xr", status: "REJECTED" }),
      row({ ingestId: "mi_p", ingestSeq: 13n, artifactDigest: "0xp", rowProperty: "humidity" }),
      row({ ingestId: "mi_w", ingestSeq: 14n, artifactDigest: "0xw", observedAt: "2026-12-02T13:00:00.000Z" }),
    ];
    const p = buildCandidatePartition(baseArgs(rows));
    const total = p.included.length + p.quarantined.length + p.propertyNotRequired.length + p.outsideWindow.length;
    expect(total).toBe(4);
  });
});

describe("InMemoryEvidenceProvider seam", () => {
  it("readIngestRows returns only rows at or below watermark, ordered by ingestSeq", async () => {
    const provider = new InMemoryEvidenceProvider();
    provider.addRow(row({ ingestSeq: 5n }));
    provider.addRow(row({ ingestId: "mi_2", ingestSeq: 200n }));
    provider.addRow(row({ ingestId: "mi_3", ingestSeq: 50n }));
    const rows = await provider.readIngestRows({ watermarkSeq: 100n });
    expect(rows.map((r) => r.ingestSeq)).toEqual([5n, 50n]);
  });

  it("provider failure is typed, never a silent null", async () => {
    const provider = new InMemoryEvidenceProvider();
    provider.failNext("artifact store unavailable");
    await expect(provider.readIngestRows({ watermarkSeq: 1n })).rejects.toMatchObject({
      name: "EvidenceProviderError",
    });
  });
});
