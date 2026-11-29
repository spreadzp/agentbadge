/**
 * SLICE-267-01 — Explorer domain contract: both canonical sources
 * (shipment replay + process-demo showcase) must map into the SAME
 * fields — the multi-source seam is tested at design level, not only
 * on shipment (267-01 AC). Read-side leniency: OPEN kind/type/status/
 * domain fields never break the parse for older clients.
 */

import { describe, expect, it } from "vitest";
import {
  EXPLORER_DOMAINS,
  EXPLORER_SOURCE_TYPES,
  ExplorerDomainSchema,
  ExplorerEvidenceRefSchema,
  ExplorerProcessDetailSchema,
  ExplorerTimelineEntrySchema,
  TrustMetadataSchema,
  type ExplorerProcessDetail,
} from "../../src/server/lib/explorer/contract";
import {
  CONTENT_INTERPRETATIONS,
  CoordinateSpaceSchema,
  ExplorerPositionSchema,
} from "../../src/server/lib/explorer/spatial";
import {
  ExplorerEmptyStateSchema,
  ExplorerErrorSchema,
  ExplorerSceneSchema,
  EXPLORER_EMPTY_STATES,
  EXPLORER_ERROR_CODES,
  MapRefSchema,
  PublicationEntrySchema,
  SnapshotMetaSchema,
  ViewContextSchema,
  WorldViewSchema,
} from "../../src/server/lib/explorer/view";

const ADDR = (b: string) => `0x${b.repeat(20)}` as const;
const CLIENT = ADDR("aa");
const CARRIER = ADDR("bb");
const SENSOR = ADDR("ee");
const HASH: `0x${string}` = `0x${"cd".repeat(32)}`;
const TX: `0x${string}` = `0x${"ef".repeat(32)}`;

/** Full process detail as mapped from ShipmentReplayResponse —
 *  sourceRef.type=shipment, verbatim statuses, advisory flags. */
const SHIPMENT_PROCESS: ExplorerProcessDetail = {
  processId: "shp-demo-1",
  sourceRef: { type: "shipment", id: "shp-demo-1" },
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  domain: "SUPPLY_CHAIN",
  status: "in_progress",
  trust: {
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "shipment", id: "shp-demo-1" },
    provenanceStatus: "ASSERTED",
    verificationStatus: "ADVISORY_ONLY",
  },
  timeline: [
    { ordinal: 1, kind: "work_offer", ts: "2026-11-07T12:00:00Z" },
    {
      ordinal: 4,
      kind: "handoff",
      ts: "2026-11-07T12:05:00Z",
      stepRef: "hop:0",
    },
    { ordinal: 5, kind: "pay", ts: "2026-11-07T12:06:00Z", stepRef: "hop:0" },
  ],
  steps: [
    {
      stepId: "hop:0",
      index: 0,
      kind: "hop",
      status: "paid",
      participants: [
        { slot: "custodian", address: CARRIER, type: "org", label: "Carrier Co" },
        { slot: "device", address: SENSOR, type: "device", label: "temp-01" },
      ],
      evidence: [
        {
          type: "temperature",
          hash: HASH,
          issuer: { type: "device", label: "temp-01" },
          issuerIsParty: false,
        },
      ],
      provenance: { rolesAssertedBy: CLIENT, evidenceAssertedBy: CLIENT },
      advisoryFlags: ["tempViolation"],
    },
    { stepId: "hop:1", index: 1, kind: "hop", status: "offered" },
  ],
  economics: {
    obligations: [
      {
        id: "hop:0",
        amount: "10.5",
        currency: "USDC",
        status: "paid",
        txRefs: { settle: TX },
      },
      { id: "hop:1", amount: "4", currency: "USDC", status: "offered" },
    ],
    outstanding: "4",
    metrics: { completedPct: 50 },
  },
  advisoryFlags: ["tempViolation"],
  limits: [
    "linear hops only",
    "evidence is advisory — not verified",
    "pay/txHash are ledger-asserted — not independently chain-verified",
  ],
};

/** Full process detail as mapped from GET /api/demo/showcase —
 *  sourceRef.type=process-demo-task, same contract fields. */
const DEMO_PROCESS: ExplorerProcessDetail = {
  processId: "pd-task-7",
  sourceRef: { type: "process-demo-task", id: "pd-task-7" },
  reality: "DIGITAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  domain: "DIGITAL_SERVICE",
  status: "settled",
  trust: {
    reality: "DIGITAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "process-demo-task", id: "pd-task-7" },
    provenanceStatus: "MIXED",
    verificationStatus: "ACCEPTED",
    verificationDetail: "ACCEPTED: THREE_FACTOR_APPROVED",
  },
  timeline: [
    { ordinal: 0, kind: "assigned", ts: "2026-11-20T10:00:00Z", producer: "operator" },
    {
      ordinal: 3,
      kind: "verdict",
      ts: "2026-11-20T10:30:00Z",
      producer: "system",
      stepRef: "execution:exec-9:iter:1",
      detail: { decision: "ACCEPTED" },
    },
  ],
  steps: [
    {
      stepId: "execution:exec-9",
      index: 0,
      kind: "execution",
      status: "closed",
      label: "coder",
      participants: [{ slot: "coder", agentId: "agent-1", label: "octocat" }],
    },
    {
      stepId: "obligation:coder",
      index: 1,
      kind: "obligation",
      status: "CONFIRMED",
      label: "coder",
    },
  ],
  economics: {
    obligations: [
      {
        id: "0x1a2b",
        role: "coder",
        amount: "12",
        currency: "USDC",
        status: "CONFIRMED",
        condition: "FINAL_ACCEPTANCE",
        txRefs: { deposit: TX, release: TX },
      },
    ],
    settled: "12",
    metrics: { escrowed: "12", usedTokens: 48210, budgetSignal: "ok" },
  },
  limits: [
    "settlement is escrow-fact, not real-world delivery proof",
    "verification is acceptance verdict, not code audit",
  ],
};

describe("ExplorerProcessDetail — multi-source contract", () => {
  it("represents a shipment-mapped process with all fields", () => {
    const res = ExplorerProcessDetailSchema.safeParse(SHIPMENT_PROCESS);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.sourceRef.type).toBe("shipment");
      expect(res.data.trust.verificationStatus).toBe("ADVISORY_ONLY");
      expect(res.data.steps[0]?.advisoryFlags).toContain("tempViolation");
    }
  });

  it("represents a process-demo-task in the same contract fields", () => {
    const res = ExplorerProcessDetailSchema.safeParse(DEMO_PROCESS);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.sourceRef.type).toBe("process-demo-task");
      expect(res.data.trust.verificationStatus).toBe("ACCEPTED");
      expect(res.data.economics?.obligations[0]?.txRefs?.release).toBe(TX);
    }
  });

  it("requires limits to be a non-empty array (D-215-3 pattern)", () => {
    expect(
      ExplorerProcessDetailSchema.safeParse({ ...SHIPMENT_PROCESS, limits: [] })
        .success,
    ).toBe(false);
  });

  it("keeps reality/environment/operatingMode as separate required fields (G17)", () => {
    for (const key of ["reality", "environment", "operatingMode"] as const) {
      const broken = { ...SHIPMENT_PROCESS };
      delete (broken as Record<string, unknown>)[key];
      expect(
        ExplorerProcessDetailSchema.safeParse(broken).success,
        `missing ${key}`,
      ).toBe(false);
    }
    expect(
      ExplorerProcessDetailSchema.safeParse({ ...SHIPMENT_PROCESS, reality: "REAL" })
        .success,
    ).toBe(false);
  });
});

describe("lenient read-schema", () => {
  it("accepts an unknown sourceRef.type (open union)", () => {
    const p = {
      ...SHIPMENT_PROCESS,
      sourceRef: { type: "future-source-2099", id: "x1" },
    };
    expect(ExplorerProcessDetailSchema.safeParse(p).success).toBe(true);
    expect(EXPLORER_SOURCE_TYPES).toEqual(["shipment", "process-demo-task"]);
  });

  it("accepts unknown timeline/step kind as opaque string", () => {
    expect(
      ExplorerTimelineEntrySchema.safeParse({
        ordinal: 9,
        kind: "kind_from_the_future",
        ts: "2026-11-07T12:00:00Z",
      }).success,
    ).toBe(true);
    const p = {
      ...SHIPMENT_PROCESS,
      steps: [{ stepId: "x:1", index: 0, kind: "new_step_kind", status: "weird" }],
    };
    expect(ExplorerProcessDetailSchema.safeParse(p).success).toBe(true);
  });

  it("domain is optional and lenient (D-266-42)", () => {
    const { domain: _omit, ...noDomain } = SHIPMENT_PROCESS;
    expect(ExplorerProcessDetailSchema.safeParse(noDomain).success).toBe(true);
    expect(ExplorerDomainSchema.safeParse("FUTURE_DOMAIN").success).toBe(true);
    for (const d of EXPLORER_DOMAINS) {
      expect(ExplorerDomainSchema.safeParse(d).success).toBe(true);
    }
  });

  it("accepts per-step reality override on timeline entries (D-266-42)", () => {
    expect(
      ExplorerTimelineEntrySchema.safeParse({
        ordinal: 2,
        kind: "handoff",
        ts: "2026-11-07T12:05:00Z",
        reality: "VIRTUAL",
      }).success,
    ).toBe(true);
    expect(
      ExplorerTimelineEntrySchema.safeParse({
        ordinal: 2,
        kind: "handoff",
        ts: "2026-11-07T12:05:00Z",
        reality: "SIMULATION", // SIMULATION ≠ reality axis — rejected
      }).success,
    ).toBe(false);
  });
});

describe("trust + evidence whitelist", () => {
  it("TrustMetadata is object-scope on the process (G53)", () => {
    const broken = { ...SHIPMENT_PROCESS };
    delete (broken as Record<string, unknown>).trust;
    expect(ExplorerProcessDetailSchema.safeParse(broken).success).toBe(false);
    expect(
      TrustMetadataSchema.safeParse({ ...SHIPMENT_PROCESS.trust, provenanceStatus: "GREEN" })
        .success,
    ).toBe(false);
  });

  it("evidence ref has NO uri/content field — whitelist by construction (D-266-10)", () => {
    const res = ExplorerEvidenceRefSchema.safeParse({
      type: "temperature",
      hash: HASH,
      uri: "https://internal.example/secret-sensor-payload",
      issuer: { type: "device" },
    });
    expect(res.success).toBe(true);
    // uri is stripped on parse — never emitted by the contract.
    if (res.success) {
      expect("uri" in res.data).toBe(false);
    }
  });

  it("synthetic flag + verifyUrl are optional typed fields (D-266-11)", () => {
    expect(
      ExplorerEvidenceRefSchema.safeParse({
        type: "signature",
        hash: "0xabcd",
        synthetic: true,
        verifyUrl: "https://testnet.arcscan.app/tx/0x1",
      }).success,
    ).toBe(true);
  });
});

describe("Position / CoordinateSpace / scene (D-266-25)", () => {
  it("position is a discriminated union slot|geo (G35)", () => {
    expect(
      ExplorerPositionSchema.safeParse({ kind: "slot", slotId: "hub-3" }).success,
    ).toBe(true);
    expect(
      ExplorerPositionSchema.safeParse({ kind: "geo", lat: 51.9, lon: 4.5 }).success,
    ).toBe(true);
    expect(
      ExplorerPositionSchema.safeParse({ kind: "geo", lat: 91, lon: 0 }).success,
    ).toBe(false);
    expect(
      ExplorerPositionSchema.safeParse({ slotId: "hub-3" }).success,
    ).toBe(false);
  });

  it("SCHEMATIC fully defined; GEO reserved in the type (G36/G37)", () => {
    expect(
      CoordinateSpaceSchema.safeParse({ id: "cs-1", type: "SCHEMATIC" }).success,
    ).toBe(true);
    expect(
      CoordinateSpaceSchema.safeParse({ id: "cs-2", type: "GEO", crs: "EPSG:4326" })
        .success,
    ).toBe(true);
    expect(
      CoordinateSpaceSchema.safeParse({ id: "cs-3", type: "GEO_ANCHORED_FICTIONAL" })
        .success,
    ).toBe(false);
    for (const ci of CONTENT_INTERPRETATIONS) {
      expect(
        ExplorerSceneSchema.safeParse({
          coordinateSpace: { id: "cs-1", type: "SCHEMATIC" },
          contentInterpretation: ci,
          nodes: [],
          edges: [],
          assets: [],
        }).success,
        `interpretation=${ci}`,
      ).toBe(true);
    }
  });

  it("scene entities carry canonical sourceRefs (no new domain ids)", () => {
    const scene = {
      coordinateSpace: { id: "cs-1", type: "SCHEMATIC" },
      contentInterpretation: "ABSTRACT",
      nodes: [
        {
          id: "node-warehouse",
          nodeType: "actor",
          sourceRef: { type: "shipment", id: "shp-demo-1" },
          position: { kind: "slot", slotId: "hub-1" },
          label: "Rotterdam Hub",
        },
      ],
      edges: [
        {
          id: "edge-1",
          fromNodeId: "node-a",
          toNodeId: "node-warehouse",
          sourceRef: { type: "shipment", id: "shp-demo-1" },
        },
      ],
      assets: [
        {
          id: "asset-batch-7",
          sourceRef: { type: "shipment", id: "shp-demo-1" },
          displayLabel: "Batch #7",
        },
      ],
    };
    const res = ExplorerSceneSchema.safeParse(scene);
    expect(res.success).toBe(true);
    // node without canonical sourceRef → rejected
    const noRef = {
      ...scene,
      nodes: [{ id: "n", nodeType: "actor", position: { kind: "slot", slotId: "s" } }],
    };
    expect(ExplorerSceneSchema.safeParse(noRef).success).toBe(false);
  });
});

describe("WorldView / MapRef / ViewContext (D-266-23)", () => {
  const world = {
    worldViewId: "live-world",
    label: "Live World — real processes",
    mode: "LIVE",
    supportedReality: ["PHYSICAL", "DIGITAL"],
    mapIds: ["pof-map"],
  };

  it("WorldView carries NO trust fields (G47)", () => {
    const res = WorldViewSchema.safeParse(world);
    expect(res.success).toBe(true);
    if (res.success) {
      expect("trust" in res.data).toBe(false);
      expect("reality" in res.data).toBe(false);
    }
  });

  it("worldViewId ≠ mapId — different identifiers (G48)", () => {
    const w = WorldViewSchema.parse(world);
    const m = MapRefSchema.parse({
      mapId: "pof-map",
      version: "1.0.0",
      shellApiVersion: "shell.v1",
      schemaVersion: "explorer.v1",
    });
    expect(w.worldViewId).not.toBe(m.mapId);
    expect("worldViewId" in m).toBe(false);
    expect("mapId" in w).toBe(false);
    expect(w.mapIds).toContain(m.mapId);
  });

  it("ViewContext is presentation context — axes + optional artifactId", () => {
    expect(
      ViewContextSchema.safeParse({
        viewMode: "RECORDED",
        reality: "VIRTUAL",
        environment: "TESTNET",
        operatingMode: "SIMULATION",
        artifactId: "artifact-scenario-1",
      }).success,
    ).toBe(true);
  });
});

describe("SnapshotMeta / consistency (D-266-31)", () => {
  it("CONSISTENT | DEGRADED only; appliedThroughSeq is bigint-string", () => {
    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: "ledger:42",
        generatedAt: "2026-11-29T10:00:00Z",
        consistency: "CONSISTENT",
        appliedThroughSeq: "42",
      }).success,
    ).toBe(true);
    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: "pdemo:1764331200000",
        generatedAt: "2026-11-29T10:00:00Z",
        consistency: "DEGRADED",
      }).success,
    ).toBe(true);
    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: "ledger:42",
        generatedAt: "2026-11-29T10:00:00Z",
        consistency: "STALE",
      }).success,
    ).toBe(false);
    expect(
      SnapshotMetaSchema.safeParse({
        snapshotVersion: "ledger:42",
        generatedAt: "2026-11-29T10:00:00Z",
        consistency: "CONSISTENT",
        appliedThroughSeq: "4.2",
      }).success,
    ).toBe(false);
  });
});

describe("PublicationEntry (267-02 dep)", () => {
  it("parses a curated entry; sourceType is closed", () => {
    expect(
      PublicationEntrySchema.safeParse({
        processId: "shp-demo-1",
        sourceType: "shipment",
        order: 0,
        featuredLabel: "Cold Chain Demo",
        publishedAt: "2026-11-29T10:00:00Z",
        visible: true,
      }).success,
    ).toBe(true);
    expect(
      PublicationEntrySchema.safeParse({
        processId: "x",
        sourceType: "unknown-source",
        order: 0,
        publishedAt: "2026-11-29T10:00:00Z",
        visible: true,
      }).success,
    ).toBe(false);
  });
});

describe("empty/error states (D-266-16)", () => {
  it("declares the distinct semantic states", () => {
    for (const s of [
      "EMPTY_WORLD",
      "NO_PUBLIC_PROCESSES",
      "NO_REPLAY_AVAILABLE",
    ]) {
      expect(EXPLORER_EMPTY_STATES).toContain(s);
      expect(ExplorerEmptyStateSchema.safeParse(s).success).toBe(true);
    }
    for (const c of [
      "PROCESS_HIDDEN",
      "DATA_UNAVAILABLE",
      "SOURCE_UNAVAILABLE",
    ]) {
      expect(EXPLORER_ERROR_CODES).toContain(c);
    }
  });

  it("error envelope parses known codes and lenient unknown codes", () => {
    expect(
      ExplorerErrorSchema.safeParse({
        error: { code: "PROCESS_HIDDEN", message: "process not public" },
      }).success,
    ).toBe(true);
    expect(
      ExplorerErrorSchema.safeParse({
        error: { code: "FUTURE_CODE", message: "new error" },
      }).success,
    ).toBe(true);
  });
});
