/**
 * SLICE-268-06 — trust chrome honesty (D-266-26, G61): RECORDED /
 * SIMULATION markings always win; nothing derived from package
 * content; statuses are words+glyphs, never color alone.
 */
import { describe, expect, it } from "vitest";
import {
  objectTrustLine,
  trustLine,
  type TrustAxes,
} from "../lib/trust-chrome";
import { statusMark } from "../lib/format";
import type { TrustMetadata } from "../lib/contract";

const LIVE_PHYS: TrustAxes = {
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  viewMode: "LIVE",
};

describe("trustLine — RECORDED/SIMULATION always win", () => {
  it("LIVE physical view → real-data line, not recorded", () => {
    const l = trustLine(LIVE_PHYS);
    expect(l.recorded).toBe(false);
    expect(l.headline).toContain("real-world");
    expect(l.headline.toLowerCase()).not.toContain("recorded");
    expect(l.chips.map((c) => c.label)).toEqual([
      "PHYSICAL",
      "TESTNET",
      "LIVE",
      "LIVE VIEW",
    ]);
  });

  it("RECORDED viewMode → recorded markers even on LIVE axes (G61)", () => {
    const l = trustLine({ ...LIVE_PHYS, viewMode: "RECORDED" });
    expect(l.recorded).toBe(true);
    expect(l.headline).toContain("recorded presentation");
    expect(l.headline).toContain("not a live feed");
    expect(l.chips.map((c) => c.label)).toContain("RECORDED");
  });

  it("SIMULATION operatingMode → demonstration line, never 'real'", () => {
    const l = trustLine({ ...LIVE_PHYS, operatingMode: "SIMULATION" });
    expect(l.recorded).toBe(true);
    expect(l.headline).toContain("simulated operations");
    expect(l.headline).not.toContain("real-world");
    expect(l.headline.toLowerCase()).not.toMatch(/\blive\b/);
  });

  it("SHADOW → honest non-canonical wording, still recorded-marked", () => {
    const l = trustLine({ ...LIVE_PHYS, operatingMode: "SHADOW" });
    expect(l.recorded).toBe(true);
    expect(l.headline).toContain("non-canonical");
  });

  it("every marking is a word — chips carry no color-only meaning", () => {
    for (const c of trustLine(LIVE_PHYS).chips) {
      expect(c.label.length).toBeGreaterThan(0);
      expect(["ok", "warn", "dim"]).toContain(c.tone);
    }
  });
});

describe("objectTrustLine — per-object provenance verbatim (G53)", () => {
  const trust: TrustMetadata = {
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "shipment", id: "shp-1" },
    provenanceStatus: "SOURCE_VERIFIED",
    verificationStatus: "ACCEPTED",
  };

  it("renders the object's own words, unaggregated", () => {
    expect(objectTrustLine(trust)).toBe(
      "provenance SOURCE_VERIFIED · verification ACCEPTED",
    );
  });

  it("verificationDetail passes through verbatim", () => {
    const t = { ...trust, verificationDetail: "2/3 signatures" };
    expect(objectTrustLine(t)).toContain("2/3 signatures");
  });
});

describe("statusMark — status = word + glyph, never color alone", () => {
  it("known statuses get distinct glyphs", () => {
    expect(statusMark("verified")).toBe("✓ verified");
    expect(statusMark("pending")).toBe("… pending");
    expect(statusMark("failed")).toBe("✗ failed");
    expect(statusMark("withdrawn")).toBe("— withdrawn");
  });

  it("unknown status keeps the word + neutral mark, no guessing", () => {
    expect(statusMark("brand_new_state")).toBe("· brand_new_state");
  });
});
