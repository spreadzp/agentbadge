/**
 * EPIC-268 / SLICE-268-01 — ViewContext derivation (r4 Q9, D-266-26).
 *
 * ViewContext is the PRESENTATION context of the mounted view —
 * {viewMode, reality, environment, operatingMode, artifactId?} —
 * passed through the whole scene tree. It never replaces the
 * object-scope trust fields each process/step/evidence carries.
 *
 * LIVE/RECORDED is ONE mechanism: viewMode comes from the mounted
 * WorldView's mode (data, not a UI toggle) — the same derivation
 * serves a RECORDED artifact view unchanged (269 hangs artifactId
 * on it). Reality/env/mode describe the map's content class: v1 maps
 * are single-source, so the map's served source type fixes the
 * expected reality (shipment→PHYSICAL, process-demo-task→DIGITAL);
 * TESTNET/LIVE are the v1 source-level constants (267 contract).
 * Per-object axes on cards always win over context defaults.
 */
import type {
  ExplorerEnvironment,
  ExplorerOperatingMode,
  ExplorerProcess,
  ExplorerReality,
  ExplorerViewMode,
  ViewContext,
} from "./contract";

/** v1 source→reality presentation mapping (map-level default only —
 *  the object's own trust fields remain authoritative). */
/** Null-prototype — servedSourceTypes entries are upstream strings
 *  and must not resolve Object.prototype members (268-08 audit M-4). */
const SOURCE_REALITY: Record<string, ExplorerReality> = Object.assign(
  Object.create(null),
  {
    shipment: "PHYSICAL",
    "process-demo-task": "DIGITAL",
  },
);

/** The only map field the derivation needs — accepts the API
 *  descriptor and the normalized mount manifest alike (268-02). */
type SourceSet = { servedSourceTypes: readonly string[] };

export function viewContextFor(input: {
  viewMode: ExplorerViewMode;
  map: SourceSet;
  sample?: ExplorerProcess;
  artifactId?: string;
}): ViewContext {
  const first = input.sample;
  const sourceDefault =
    SOURCE_REALITY[input.map.servedSourceTypes[0] ?? ""] ?? "PHYSICAL";
  const ctx: ViewContext = {
    viewMode: input.viewMode,
    reality: first?.reality ?? sourceDefault,
    environment: first?.environment ?? "TESTNET",
    operatingMode: first?.operatingMode ?? "LIVE",
    ...(input.artifactId ? { artifactId: input.artifactId } : {}),
  };
  return ctx;
}

export type {
  ExplorerEnvironment,
  ExplorerOperatingMode,
  ExplorerReality,
  ExplorerViewMode,
  ViewContext,
};
