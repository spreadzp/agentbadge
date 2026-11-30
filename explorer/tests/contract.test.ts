/**
 * SLICE-268-01 — contract mirror + ViewContext derivation. The mirror
 * is the drift detector: a server-side contract change that no longer
 * parses here must fail loudly (minimal-consumer discipline).
 * viewContextFor is the single LIVE/RECORDED mechanism — viewMode from
 * the WorldView, axes defaulted from the map's source class, per-object
 * trust fields untouched.
 */
import { describe, expect, it } from "vitest";
import {
  ExplorerErrorSchema,
  ExplorerProcessSchema,
  SnapshotMetaSchema,
  ViewContextSchema,
  type ExplorerMapDescriptor,
  type ExplorerProcess,
} from "../lib/contract";
import { viewContextFor } from "../lib/view-context";

const card: ExplorerProcess = {
  processId: "p1",
  sourceRef: { type: "shipment", id: "p1" },
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  status: "in_progress",
  trust: {
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "shipment", id: "p1" },
    provenanceStatus: "ASSERTED",
    verificationStatus: "ADVISORY_ONLY",
  },
};

const map: ExplorerMapDescriptor = {
  ref: {
    mapId: "m",
    version: "1",
    shellApiVersion: "shell.v1",
    schemaVersion: "explorer.v1",
  },
  coordinateSpace: { id: "cs", type: "SCHEMATIC" },
  contentInterpretation: "ABSTRACT",
  servedSourceTypes: ["process-demo-task"],
};

describe("viewContextFor — one mechanism for LIVE/RECORDED", () => {
  it("viewMode comes from the world, axes from the sample card", () => {
    const ctx = viewContextFor({ viewMode: "LIVE", map, sample: card });
    expect(ViewContextSchema.safeParse(ctx).success).toBe(true);
    expect(ctx.viewMode).toBe("LIVE");
    expect(ctx.reality).toBe("PHYSICAL"); // card wins over map default
  });

  it("RECORDED flows through the same derivation (+artifactId)", () => {
    const ctx = viewContextFor({
      viewMode: "RECORDED",
      map,
      artifactId: "artifact-9",
    });
    expect(ctx.viewMode).toBe("RECORDED");
    expect(ctx.artifactId).toBe("artifact-9");
    expect(ctx.reality).toBe("DIGITAL"); // map source-class default
  });

  it("without a sample card the map source class supplies axes", () => {
    const ctx = viewContextFor({ viewMode: "LIVE", map });
    expect(ctx).toMatchObject({
      reality: "DIGITAL",
      environment: "TESTNET",
      operatingMode: "LIVE",
    });
  });
});

describe("contract mirror — envelopes", () => {
  it("SnapshotMeta accepts both watermark kinds", () => {
    for (const v of ["ledger:35", "pdemo:1764331200000", "registry:abc123"]) {
      expect(
        SnapshotMetaSchema.safeParse({
          snapshotVersion: v,
          generatedAt: "2026-11-30T10:00:00Z",
          consistency: "CONSISTENT",
        }).success,
        v,
      ).toBe(true);
    }
  });

  it("process card rejects missing trust (object-scope required)", () => {
    const { trust, ...noTrust } = card;
    void trust;
    expect(ExplorerProcessSchema.safeParse(noTrust).success).toBe(false);
  });

  it("error envelope parses PROCESS_HIDDEN and lenient unknown codes", () => {
    expect(
      ExplorerErrorSchema.safeParse({
        error: { code: "PROCESS_HIDDEN", message: "withdrawn" },
      }).success,
    ).toBe(true);
    expect(
      ExplorerErrorSchema.safeParse({
        error: { code: "FUTURE_CODE_2099", message: "new" },
      }).success,
    ).toBe(true);
  });
});
