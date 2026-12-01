/**
 * SLICE-269-01 — Artifact manifest schema (D-266-32).
 *
 * The manifest is an immutable record of what was selected and
 * published — NOT a ledger copy, NOT an autonomous replay. Three
 * independent status axes + replayAvailability are served-shape
 * fields (computed at serve, 269-04), never stored declarations:
 * a frozen status inside an immutable record would go stale and lie
 * (268 H-3 lesson).
 */

import { describe, expect, it } from "vitest";
import {
  ARTIFACT_REPLAY_AVAILABILITY,
  ARTIFACT_SCHEMA_VERSION,
  ArtifactManifestSchema,
  ArtifactViewSchema,
  RECORDING_STATUSES,
  INTEGRITY_STATUSES,
  SOURCE_STATUSES,
  artifactIdFor,
  isSupportedSchemaVersion,
  parseSnapshotWatermark,
} from "../../src/server/lib/artifacts/manifest";

const HASH_A = "ab".repeat(32);
const HASH_B = "cd".repeat(32);

const evt = (seq: number, ref: string, hash = HASH_A) => ({
  seq,
  eventRef: ref,
  eventHash: hash,
});

/** A manifest that must parse — every test mutates ONE property. */
const MANIFEST = {
  artifactId: artifactIdFor("dogfood-1", "ledger:100"),
  version: "1",
  schemaVersion: ARTIFACT_SCHEMA_VERSION,
  source: {
    processId: "dogfood-1",
    snapshotVersion: "ledger:100",
  },
  events: [evt(10, "evt_a"), evt(50, "evt_b"), evt(100, "evt_c")],
  displaySnapshot: {
    processId: "dogfood-1",
    sourceRef: { type: "shipment", id: "dogfood-1" },
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    status: "delivered",
  },
  integrity: { algorithm: "sha256", payloadHash: HASH_B },
  recordedAt: "2026-11-30T12:00:00.000Z",
  limits: ["recorded projection — not a ledger copy"],
};

const parse = (m: unknown) => ArtifactManifestSchema.safeParse(m);
const ok = (m: unknown) => parse(m).success;

describe("ArtifactManifest — valid shapes", () => {
  it("accepts the canonical minimal manifest", () => {
    expect(ok(MANIFEST)).toBe(true);
  });

  it("accepts optional verdictRef / advisoryFlags / labels", () => {
    expect(
      ok({
        ...MANIFEST,
        source: { ...MANIFEST.source, verdictRef: "verdict:task:42" },
        displaySnapshot: {
          ...MANIFEST.displaySnapshot,
          featuredLabel: "Fresh Fish",
          description: "recorded run",
          advisoryFlags: ["tempViolation"],
        },
      }),
    ).toBe(true);
  });

  it("accepts a pdemo (non-ledger) snapshotVersion", () => {
    const m = {
      ...MANIFEST,
      artifactId: artifactIdFor("task-9", "pdemo:0123456789abcdef"),
      source: { processId: "task-9", snapshotVersion: "pdemo:0123456789abcdef" },
      displaySnapshot: {
        ...MANIFEST.displaySnapshot,
        processId: "task-9",
        sourceRef: { type: "process-demo-task", id: "task-9" },
      },
      events: [evt(1, "rec_1"), evt(2, "rec_2")],
    };
    expect(ok(m)).toBe(true);
  });
});

describe("ArtifactManifest — structural rejects", () => {
  it("rejects a missing manifest block member with a reason", () => {
    const { integrity: _dropped, ...broken } = MANIFEST as Record<
      string,
      unknown
    >;
    const res = parse(broken);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some((i) => i.path[0] === "integrity")).toBe(
        true,
      );
    }
  });

  it("rejects undeclared top-level keys (strictObject)", () => {
    expect(ok({ ...MANIFEST, extra: true })).toBe(false);
  });

  it("rejects undeclared nested keys (strictObject)", () => {
    expect(
      ok({
        ...MANIFEST,
        source: { ...MANIFEST.source, evidenceUri: "ipfs://secret" },
      }),
    ).toBe(false);
  });

  it("rejects displaySnapshot fields outside the 267 whitelist", () => {
    expect(
      ok({
        ...MANIFEST,
        displaySnapshot: {
          ...MANIFEST.displaySnapshot,
          evidenceContent: "raw sensor dump",
        },
      }),
    ).toBe(false);
  });

  it("rejects an empty events list", () => {
    expect(ok({ ...MANIFEST, events: [] })).toBe(false);
  });

  it("rejects an event without eventHash", () => {
    const { eventHash: _h, ...noHash } = evt(10, "evt_a") as Record<
      string,
      unknown
    >;
    expect(ok({ ...MANIFEST, events: [noHash] })).toBe(false);
  });

  it("rejects non-hex and uppercase (non-canonical) eventHash", () => {
    expect(ok({ ...MANIFEST, events: [evt(10, "evt_a", "zz" + "a".repeat(62))] })).toBe(false);
    expect(ok({ ...MANIFEST, events: [evt(10, "evt_a", "AB".repeat(32))] })).toBe(false);
  });

  it("rejects a wrong schemaVersion", () => {
    expect(ok({ ...MANIFEST, schemaVersion: "scenario-artifact.v0" })).toBe(false);
    expect(ok({ ...MANIFEST, schemaVersion: "explorer.v1" })).toBe(false);
  });

  it("rejects a path-unsafe version", () => {
    expect(ok({ ...MANIFEST, version: "../evil" })).toBe(false);
    expect(ok({ ...MANIFEST, version: "a/b" })).toBe(false);
    expect(ok({ ...MANIFEST, version: "..hidden" })).toBe(false);
  });

  it("rejects non-ISO recordedAt", () => {
    expect(ok({ ...MANIFEST, recordedAt: "yesterday" })).toBe(false);
  });
});

describe("ArtifactManifest — cross-field consistency (superRefine)", () => {
  it("rejects events beyond the ledger watermark", () => {
    const m = { ...MANIFEST, events: [evt(10, "a"), evt(101, "b")] };
    expect(ok(m)).toBe(false);
  });

  it("rejects unsorted event seq", () => {
    const m = { ...MANIFEST, events: [evt(50, "a"), evt(10, "b")] };
    expect(ok(m)).toBe(false);
  });

  it("rejects duplicate seq", () => {
    const m = { ...MANIFEST, events: [evt(50, "a"), evt(50, "b")] };
    expect(ok(m)).toBe(false);
  });

  it("rejects displaySnapshot/source processId disagreement (M-8)", () => {
    const m = {
      ...MANIFEST,
      displaySnapshot: {
        ...MANIFEST.displaySnapshot,
        processId: "other-proc",
        sourceRef: { type: "shipment", id: "other-proc" },
      },
    };
    expect(ok(m)).toBe(false);
  });

  it("rejects sourceRef.id ≠ source.processId", () => {
    const m = {
      ...MANIFEST,
      displaySnapshot: {
        ...MANIFEST.displaySnapshot,
        sourceRef: { type: "shipment", id: "not-dogfood-1" },
      },
    };
    expect(ok(m)).toBe(false);
  });

  it("rejects empty limits — the record must declare its limits", () => {
    expect(ok({ ...MANIFEST, limits: [] })).toBe(false);
  });
});

describe("ArtifactManifest — hostile ids & text", () => {
  it("rejects prototype-key artifactIds at parse (M-4)", () => {
    for (const bad of ["__proto__", "constructor", "prototype", "hasOwnProperty"]) {
      expect(ok({ ...MANIFEST, artifactId: bad }), bad).toBe(false);
    }
    expect(ok({ ...MANIFEST, artifactId: "../escape" })).toBe(false);
    expect(ok({ ...MANIFEST, artifactId: "art:../x" })).toBe(false);
  });

  it("rejects a well-formed artifactId that does not match derivation is NOT required — charset only", () => {
    expect(ok({ ...MANIFEST, artifactId: "art:" + "0".repeat(24) })).toBe(true);
  });

  it("strips Cf/Cc control chars from free-text fields (M-5)", () => {
    const res = parse({
      ...MANIFEST,
      displaySnapshot: {
        ...MANIFEST.displaySnapshot,
        description: "clean‍room",
      },
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.displaySnapshot.description).toBe("cleanroom");
    }
  });

  it("rejects control chars in artifactId", () => {
    expect(ok({ ...MANIFEST, artifactId: "art:" + "0".repeat(23) + "​" })).toBe(false);
  });
});

describe("ArtifactView — three independent statuses (computed at serve)", () => {
  const view = (
    recordingStatus: string,
    integrityStatus: string,
    sourceStatus: string,
    replayAvailability = "AVAILABLE",
  ) => ({
    manifest: MANIFEST,
    recordingStatus,
    integrityStatus,
    sourceStatus,
    replayAvailability,
  });

  it("every status axis switches independently — full cross-product parses", () => {
    for (const r of RECORDING_STATUSES)
      for (const i of INTEGRITY_STATUSES)
        for (const s of SOURCE_STATUSES) {
          const res = ArtifactViewSchema.safeParse(view(r, i, s));
          expect(res.success, `${r}/${i}/${s}`).toBe(true);
        }
  });

  it("integrityStatus:VALID coexists with sourceStatus:NOT_VERIFIABLE", () => {
    expect(
      ArtifactViewSchema.safeParse(
        view("RECORDED", "VALID", "NOT_VERIFIABLE"),
      ).success,
    ).toBe(true);
  });

  it("replayAvailability is a separate field — PARTIALLY_AVAILABLE expressible", () => {
    for (const ra of ARTIFACT_REPLAY_AVAILABILITY) {
      expect(
        ArtifactViewSchema.safeParse(
          view("RECORDED", "VALID", "SOURCE_VERIFIED", ra),
        ).success,
      ).toBe(true);
    }
  });

  it("rejects a status outside its closed enum", () => {
    expect(
      ArtifactViewSchema.safeParse(view("RECORDED", "VERIFIED", "SOURCE_VERIFIED"))
        .success,
    ).toBe(false);
    expect(
      ArtifactViewSchema.safeParse(view("LIVE", "VALID", "SOURCE_VERIFIED"))
        .success,
    ).toBe(false);
  });
});

describe("helpers", () => {
  it("artifactIdFor is deterministic — same natural key, same id", () => {
    expect(artifactIdFor("p1", "ledger:5")).toBe(
      artifactIdFor("p1", "ledger:5"),
    );
    expect(artifactIdFor("p1", "ledger:5")).not.toBe(
      artifactIdFor("p1", "ledger:6"),
    );
    expect(artifactIdFor("p1", "ledger:5")).not.toBe(
      artifactIdFor("p2", "ledger:5"),
    );
  });

  it("artifactIdFor output always passes the manifest id regex", () => {
    for (const [p, w] of [
      ["dogfood-1", "ledger:100"],
      ["task", "pdemo:0123456789abcdef"],
      ["__proto__", "ledger:1"],
    ]) {
      const m = { ...MANIFEST, artifactId: artifactIdFor(p, w) };
      expect(ok(m), `${p}@${w}`).toBe(true);
    }
  });

  it("parseSnapshotWatermark reads only ledger:W forms", () => {
    expect(parseSnapshotWatermark("ledger:100")).toBe(100n);
    expect(parseSnapshotWatermark("pdemo:0123456789abcdef")).toBeNull();
  });

  it("isSupportedSchemaVersion admits only the declared set", () => {
    expect(isSupportedSchemaVersion(ARTIFACT_SCHEMA_VERSION)).toBe(true);
    expect(isSupportedSchemaVersion("scenario-artifact.v9")).toBe(false);
  });
});
