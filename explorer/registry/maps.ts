/**
 * EPIC-268 / SLICE-268-02 — internal map registry (r4 Q8, G59).
 *
 * The v1 map registry is controlled by code + config: an explicit
 * allowlist of repo files, NOT a database and NOT an admin flow
 * (F-minimum — D-266-36). Adding a map = a code change here; build-
 * time validation happens at module load (a malformed package throws
 * loudly) and in tests/mount-package.test.ts end-to-end.
 *
 * Registration ≠ API visibility: the registry controls which
 * packages may mount; whether the map is served/published is the
 * platform's concern (publication registry, 267-02).
 */
import type { MapPackage } from "../lib/map-package";
import { referenceMapPackage } from "../maps/reference-map/package";

/** mapId → authored package object. The allowlist IS this map —
 *  null-prototype so "constructor"/"__proto__" mapIds (user URL)
 *  never resolve to Object.prototype members (268-08 audit M-4). */
const MAP_PACKAGES: Record<string, MapPackage> = Object.assign(
  Object.create(null),
  { "reference-map": referenceMapPackage },
);

/** Registry lookup — a mapId absent here falls through to the API-
 *  descriptor mount path (registry-first, descriptor fallback). */
export function getRegisteredPackage(mapId: string): MapPackage | undefined {
  return Object.hasOwn(MAP_PACKAGES, mapId)
    ? MAP_PACKAGES[mapId]
    : undefined;
}

export function listRegisteredMaps(): string[] {
  return Object.keys(MAP_PACKAGES);
}
