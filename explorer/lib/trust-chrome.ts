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
 *  - 268-08 H-3: axes are derived from OBSERVED data only — no card,
 *    no claim. Absent data is UNKNOWN, disagreeing cards are MIXED;
 *    the banner never invents a platform fact (a "LIVE" default on an
 *    empty world would be a fabricated claim).
 */
import type {
  ExplorerEnvironment,
  ExplorerOperatingMode,
  ExplorerProcess,
  ExplorerReality,
  ExplorerViewMode,
  TrustMetadata,
} from "./contract";

/** Axes the banner renders — a ViewContext subset; on object surfaces
 *  (process detail) the object's own trust axes fill the same slots.
 *  268-08 H-3: each axis may also be "UNKNOWN" (no data observed) or
 *  "MIXED" (published objects disagree) — honest non-claims, never
 *  invented defaults. */
export interface TrustAxes {
  reality: ExplorerReality | "MIXED" | "UNKNOWN";
  environment: ExplorerEnvironment | "MIXED" | "UNKNOWN";
  operatingMode: ExplorerOperatingMode | "MIXED" | "UNKNOWN";
  viewMode?: ExplorerViewMode;
  /** Adapter/manifest-declared data origin (268-07/268-08 H-1):
   *  FIXTURE wins every other axis — a fixture surface reads "test
   *  data", never "real". */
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

/** Unanimous value across cards, MIXED when they disagree, UNKNOWN
 *  when nothing is published — the banner states what the platform
 *  actually reported (G53 per-object values stay verbatim). */
function axisVote<T extends string>(values: readonly T[]): T | "MIXED" | "UNKNOWN" {
  const uniq = new Set(values);
  if (uniq.size === 0) return "UNKNOWN";
  if (uniq.size > 1) return "MIXED";
  return [...uniq][0]!;
}

/** Banner axes derived from the LIVE polled card list — recomputed
 *  by callers on every snapshot so the banner can never freeze a
 *  LIVE line over data that flipped to SIMULATION (268-08 H-3). */
export function bannerAxesFor(
  cards: readonly ExplorerProcess[],
  extra?: { viewMode?: ExplorerViewMode; dataOrigin?: "LIVE" | "FIXTURE" },
): TrustAxes {
  return {
    reality: axisVote(cards.map((c) => c.reality)),
    environment: axisVote(cards.map((c) => c.environment)),
    operatingMode: axisVote(cards.map((c) => c.operatingMode)),
    ...(extra?.viewMode ? { viewMode: extra.viewMode } : {}),
    ...(extra?.dataOrigin ? { dataOrigin: extra.dataOrigin } : {}),
  };
}

/** Derive the banner's single honest descriptor from axes. RECORDED
 *  viewMode or SIMULATION/SHADOW operatingMode always produce a
 *  non-live headline — the combination is never allowed to read
 *  "real-time live data". */
export function trustLine(axes: TrustAxes): TrustLine {
  const fixture = axes.dataOrigin === "FIXTURE";
  // UNKNOWN/MIXED operatingMode counts as non-live — a view whose
  // operating truth is not confirmed LIVE gets the recorded warn
  // tone, never the confident live look (268-08 H-3).
  const recorded =
    fixture ||
    axes.viewMode === "RECORDED" ||
    axes.operatingMode !== "LIVE";

  const chipTone = (
    v: string,
    positive: string,
  ): "ok" | "warn" | "dim" =>
    v === positive ? "ok" : v === "UNKNOWN" ? "dim" : "warn";

  const chips: TrustLine["chips"] = [
    ...(fixture ? [{ label: "FIXTURE DATA", tone: "warn" as const }] : []),
    { label: axes.reality, tone: chipTone(axes.reality, "PHYSICAL") },
    { label: axes.environment, tone: chipTone(axes.environment, "MAINNET") },
    {
      label: axes.operatingMode,
      tone: chipTone(axes.operatingMode, "LIVE"),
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
  } else if (axes.operatingMode === "MIXED" || axes.reality === "MIXED" || axes.environment === "MIXED") {
    headline =
      "mixed trust axes across published objects — per-object fields are authoritative";
  } else if (
    axes.operatingMode === "UNKNOWN" ||
    axes.reality === "UNKNOWN" ||
    axes.environment === "UNKNOWN"
  ) {
    headline =
      "trust axes not published for this view — read-only public view";
  } else {
    headline = `${REALITY_WORD[axes.reality as ExplorerReality]} process data — read-only public view`;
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
  if (trust.verificationDetail) {
    parts.push(trust.verificationDetail);
  }
  return parts.join(" · ");
}
