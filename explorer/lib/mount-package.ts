/**
 * EPIC-268 / SLICE-268-02 — package mount pipeline (r4 Q3).
 *
 * parse → limits-check (G63) → schema-validate (G34) → compat-check
 * (shellApiVersion ↔ shell matrix) → adapter-resolve → mount, or
 * refuse with a specific typed reason — the refusal IS the contract
 * surface, never a white screen or a swallowed error.
 *
 * `mountMap` is the unified shell entry: package registry first
 * (G59 — registry controlled by code+config), API-descriptor mount
 * as fallback for platform-served maps that aren't packaged yet.
 */
import { isRegisteredAdapter, resolveAdapter } from "./adapter-registry";
import { getRegisteredPackage } from "../registry/maps";
import type { ExplorerMapDescriptor } from "./contract";
import { MapPackageSchema, type MapPackage } from "./map-package";
import { compatCheck, mountViaApiDescriptor } from "./mount";
import {
  MountError,
  type MountResult,
} from "./mount-types";
import { checkPackageLimits, serializedByteLength } from "./package-limits";

/**
 * Run the package mount pipeline on an authored object. Throws
 * nothing — every failure mode is a typed refusal (MountResult
 * ok:false) so callers render the mount-error screen.
 */
export function mountPackage(pkg: unknown): MountResult {
  // 1. limits first (G63) — a hostile/sloppy package is refused
  //    before schema/compat ever see it.
  try {
    checkPackageLimits(pkg, serializedByteLength(pkg));
  } catch (err) {
    if (err instanceof MountError) {
      return { ok: false, reason: err.reason, message: err.message };
    }
    throw err;
  }

  // 2. schema-validate (G34): strictObject — undeclared fields fail.
  const parsed = MapPackageSchema.safeParse(pkg);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "INVALID_PACKAGE",
      message: `map package failed schema validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || i.code}: ${i.message}`)
        .slice(0, 4)
        .join("; ")
        .slice(0, 480)}`,
    };
  }
  const pack: MapPackage = parsed.data;

  // 3. compat-check — same matrix as the descriptor path.
  const compat = compatCheck({
    shellApiVersion: pack.manifest.shellApiVersion,
    schemaVersion: pack.manifest.schemaVersion,
    coordinateSpaceType: pack.coordinateSpace.type,
  });
  if (compat instanceof MountError) {
    return { ok: false, reason: compat.reason, message: compat.message };
  }

  // 4. adapter-resolve — the declared adapterId must resolve in the
  //    trusted code registry (268-03); anything else is refused,
  //    never executed (G48).
  const adapter = resolveAdapter(pack.bindings.adapterId);
  if (!adapter || !isRegisteredAdapter(pack.bindings.adapterId)) {
    return {
      ok: false,
      reason: "UNKNOWN_ADAPTER",
      message:
        `adapter "${pack.bindings.adapterId}" is not in the trusted ` +
        "adapter registry — package code is never executed (G48)",
    };
  }
  // Marking is adapter-derived first (code truth), manifest second —
  // the schema already forces agreement for fixture adapters, so the
  // two never disagree on a mount (268-08 H-1).
  const dataOrigin = adapter.dataOrigin ?? pack.manifest.dataOrigin;

  return {
    ok: true,
    via: "package",
    manifest: {
      mapId: pack.manifest.mapId,
      version: pack.manifest.version,
      shellApiVersion: pack.manifest.shellApiVersion,
      schemaVersion: pack.manifest.schemaVersion,
      title: pack.manifest.title,
      ...(pack.manifest.description
        ? { description: pack.manifest.description }
        : {}),
      coordinateSpace: {
        id: pack.coordinateSpace.id,
        type: pack.coordinateSpace.type,
        ...(pack.coordinateSpace.crs
          ? { crs: pack.coordinateSpace.crs }
          : {}),
        contentInterpretation: pack.coordinateSpace.contentInterpretation,
      },
      servedSourceTypes: [pack.bindings.projectionType],
      ...(pack.manifest.mapType
        ? { mapType: pack.manifest.mapType }
        : {}),
      ...(pack.manifest.visibility
        ? { visibility: pack.manifest.visibility }
        : {}),
      ...(dataOrigin ? { dataOrigin } : {}),
    },
    adapterId: pack.bindings.adapterId,
    compat,
    scene: pack.scene,
    presentation: pack.presentation,
    honestyPolicy: pack.honestyPolicy,
  };
}

export interface MountDeps {
  /** SSR fetcher for the API-descriptor fallback path. */
  fetchDescriptor: (
    id: string,
  ) => Promise<{ map: ExplorerMapDescriptor }>;
}

/**
 * Unified mount entry. Registry-first: a mapId in the code-controlled
 * registry mounts through the full package pipeline; otherwise fall
 * back to the platform-served descriptor (267-era maps). A package
 * whose manifest.mapId disagrees with the requested id is refused —
 * the allowlist key is the identity.
 */
export async function mountMap(
  mapId: string,
  deps: MountDeps,
): Promise<MountResult> {
  const pkg = getRegisteredPackage(mapId);
  if (pkg !== undefined) {
    if (pkg.manifest.mapId !== mapId) {
      return {
        ok: false,
        reason: "INVALID_PACKAGE",
        message:
          `registry key "${mapId}" ≠ package manifest.mapId ` +
          `"${pkg.manifest.mapId}" — registry allowlist is the identity`,
      };
    }
    return mountPackage(pkg);
  }
  return mountViaApiDescriptor(mapId, deps.fetchDescriptor);
}
