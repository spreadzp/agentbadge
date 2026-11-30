/**
 * EPIC-268 / SLICE-268-06 — trust chrome descriptor logic (pure,
 * unit-testable). The trust banner is SHELL chrome: it derives its
 * markings from the platform projection (ViewContext axes / object
 * TrustMetadata), never from map-package content — a package cannot
 * label itself REAL/VERIFIED (G43/G52) and cannot suppress the banner.
 *
 * Honesty rules (D-266-26, G61):
 *  - RECORDED/SIMULATION markings always win — a recorded view never
 *    wears a LIVE line and a simulation never reads as real operation.
 *  - Every marking is a WORD (LIVE/RECORDED/TESTNET…), not a color —
 *    statuses are locale/contrast independent (D-266-29).
 */
import type {
  ExplorerEnvironment,
  ExplorerOperatingMode,
  ExplorerReality,
  ExplorerViewMode,
  TrustMetadata,
} from "./contract";

/** Axes the banner renders — a ViewContext subset; on object surfaces
 *  (process detail) the object's own trust axes fill the same slots. */
export interface TrustAxes {
  reality: ExplorerReality;
  environment: ExplorerEnvironment;
  operatingMode: ExplorerOperatingMode;
  viewMode?: ExplorerViewMode;
  /** Package-declared data origin (268-07): FIXTURE wins every other
   *  axis — a fixture surface reads "test data", never "real". */
  dataOrigin?: "LIVE" | "FIXTURE";
}

export interface TrustLine {
  /** Every marking as a chip: word + tone class key. */
  chips: { label: string; tone: "ok" | "warn" | "dim" }[];
  /** One honest sentence for the combination. */
  headline: string;
  /** True when the view is recorded/simulated — callers may add
   *  extra recorded-marking chrome on top of the words. */
  recorded: boolean;
}

const REALITY_WORD: Record<ExplorerReality, string> = {
  PHYSICAL: "real-world",
  DIGITAL: "digital",
  VIRTUAL: "simulated-world",
};

/** Derive the banner's single honest descriptor from axes. RECORDED
 *  viewMode or SIMULATION/SHADOW operatingMode always produce a
 *  non-live headline — the combination is never allowed to read
 *  "real-time live data". */
export function trustLine(axes: TrustAxes): TrustLine {
  const fixture = axes.dataOrigin === "FIXTURE";
  const recorded =
    fixture ||
    axes.viewMode === "RECORDED" ||
    axes.operatingMode !== "LIVE";

  const chips: TrustLine["chips"] = [
    ...(fixture ? [{ label: "FIXTURE DATA", tone: "warn" as const }] : []),
    {
      label: axes.reality,
      tone: axes.reality === "PHYSICAL" ? "ok" : "warn",
    },
    {
      label: axes.environment,
      tone: axes.environment === "MAINNET" ? "ok" : "dim",
    },
    {
      label: axes.operatingMode,
      tone: axes.operatingMode === "LIVE" ? "ok" : "warn",
    },
  ];
  if (axes.viewMode) {
    chips.push({
      label: axes.viewMode === "RECORDED" ? "RECORDED" : "LIVE VIEW",
      tone: axes.viewMode === "RECORDED" ? "warn" : "ok",
    });
  }

  let headline: string;
  if (fixture) {
    headline =
      "reference fixture — authored test data, not a live process";
  } else if (axes.operatingMode === "SIMULATION") {
    headline =
      "recorded demonstration — simulated operations, not real activity";
  } else if (axes.operatingMode === "SHADOW") {
    headline =
      "shadow mode — real inputs, non-canonical effects; not live operation";
  } else if (axes.viewMode === "RECORDED") {
    headline =
      "recorded presentation — replay of captured platform data, not a live feed";
  } else {
    headline = `${REALITY_WORD[axes.reality]} process data — read-only public view`;
  }

  return { chips, headline, recorded };
}

/** Object-scope line — the object's own provenance/verification words
 *  verbatim (G53: per-object, never aggregated). */
export function objectTrustLine(trust: TrustMetadata): string {
  const parts = [
    `provenance ${trust.provenanceStatus}`,
    `verification ${trust.verificationStatus}`,
  ];
  if (trust.verificationDetail) parts.push(trust.verificationDetail);
  return parts.join(" · ");
}
