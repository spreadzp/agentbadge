/**
 * SLICE-267-02 — Publication Registry (D-266-30): the ONLY source of
 * public process listing (G66). Visibility is re-checked on every
 * request (G68) — a withdrawn process is denied even by a known link.
 * The registry holds allowlist + presentation metadata only — never
 * status/trust/economics (G67, no stale truth copy). `version()` is a
 * content hash: withdrawal rotates the version so stale caches keyed
 * on it cannot serve a hidden process (G79).
 */

import { describe, expect, it } from "vitest";
import type { PublicationEntry } from "../../src/server/lib/explorer/view";
import {
  createPublicationRegistry,
  getPublicationRegistry,
} from "../../src/server/lib/explorer/registry";
import { PUBLICATION_ENTRIES } from "../../src/server/lib/explorer/registry-data";

const entry = (
  processId: string,
  overrides: Partial<PublicationEntry> = {},
): PublicationEntry => ({
  processId,
  sourceType: "shipment",
  order: 0,
  publishedAt: "2026-11-29T00:00:00Z",
  visible: true,
  ...overrides,
});

describe("PublicationRegistry — curated allowlist (G66)", () => {
  it("the public list contains ONLY visible registry entries, curated order", () => {
    const reg = createPublicationRegistry([
      entry("shp-b", { order: 5 }),
      entry("shp-a", { order: 1 }),
      entry("shp-hidden", { order: 0, visible: false }),
      entry("pd-task-1", { sourceType: "process-demo-task", order: 2 }),
    ]);
    expect(reg.listPublished().map((e) => e.processId)).toEqual([
      "shp-a",
      "pd-task-1",
      "shp-b",
    ]);
  });

  it("rejects duplicate processIds at load — loud, not silent", () => {
    expect(() =>
      createPublicationRegistry([entry("dup"), entry("dup")]),
    ).toThrow(/duplicate processId/);
  });

  it("entries carry no status/trust/economics — schema strips them (G67)", () => {
    const dirty = {
      ...entry("shp-x"),
      status: "in_progress",
      trust: { verificationStatus: "ACCEPTED" },
      economics: { settled: "99" },
      verdict: "PASS",
    } as unknown as PublicationEntry;
    const reg = createPublicationRegistry([dirty]);
    const served = reg.listPublished()[0]!;
    for (const k of ["status", "trust", "economics", "verdict"]) {
      expect(k in served).toBe(false);
    }
  });
});

describe("serving-time visibility (G68)", () => {
  it("visible=false → PROCESS_HIDDEN on the direct link", () => {
    const reg = createPublicationRegistry([
      entry("shp-gone", { visible: false }),
      entry("shp-live"),
    ]);
    expect(reg.checkVisible("shp-gone")).toEqual({
      ok: false,
      reason: "PROCESS_HIDDEN",
    });
    expect(reg.checkVisible("shp-live").ok).toBe(true);
  });

  it("never-registered id → NOT_FOUND (hidden ≠ absent)", () => {
    const reg = createPublicationRegistry([entry("shp-live")]);
    expect(reg.checkVisible("shp-else")).toEqual({
      ok: false,
      reason: "NOT_FOUND",
    });
  });

  it("publish → list → hide → re-serve denied (withdrawal flow)", () => {
    // v1: entry published
    const v1 = createPublicationRegistry([entry("shp-t")]);
    expect(v1.checkVisible("shp-t").ok).toBe(true);
    expect(v1.listPublished()).toHaveLength(1);
    // withdrawal = new registry data (PR → deploy swaps the registry)
    const v2 = createPublicationRegistry([entry("shp-t", { visible: false })]);
    expect(v2.checkVisible("shp-t")).toEqual({
      ok: false,
      reason: "PROCESS_HIDDEN",
    });
    expect(v2.listPublished()).toHaveLength(0);
  });
});

describe("cache invalidation (G79)", () => {
  it("version() is a deterministic content hash that rotates on change", () => {
    const a = createPublicationRegistry([entry("shp-t")]);
    const b = createPublicationRegistry([entry("shp-t")]);
    expect(a.version()).toBe(b.version()); // same content → same version
    const hidden = createPublicationRegistry([
      entry("shp-t", { visible: false }),
    ]);
    expect(hidden.version()).not.toBe(a.version()); // withdrawal rotates
    const meta = createPublicationRegistry([
      entry("shp-t", { featuredLabel: "New Label" }),
    ]);
    expect(meta.version()).not.toBe(a.version()); // featured change rotates too
  });
});

describe("curated entries (registry-data)", () => {
  it("ships the two real candidates — gate shipment + canonical demo task", () => {
    const ids = PUBLICATION_ENTRIES.map((e) => e.processId);
    expect(ids).toContain("dogfood-1794151620383");
    expect(ids).toContain("10d70100-85f7-4ad2-a042-22cc65c36c18");
    const real = PUBLICATION_ENTRIES.filter((e) => e.processId !== "shp-explorer-withdrawn");
    for (const e of real) {
      expect(e.visible).toBe(true);
    }
  });

  it("withdrawn probe entry exercises the hidden path (verify-epic-267)", () => {
    const reg = getPublicationRegistry();
    const check = reg.checkVisible("shp-explorer-withdrawn");
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe("PROCESS_HIDDEN");
    expect(reg.listPublished().some((e) => e.processId === "shp-explorer-withdrawn")).toBe(false);
  });

  it("prod singleton serves the curated file", () => {
    const reg = getPublicationRegistry();
    expect(reg.checkVisible("dogfood-1794151620383").ok).toBe(true);
    expect(reg.listPublished().length).toBeGreaterThanOrEqual(2);
  });
});
