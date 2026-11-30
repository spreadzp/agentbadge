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

/** mapId → authored package object. The allowlist IS this map. */
const MAP_PACKAGES: Record<string, MapPackage> = {
  "reference-map": referenceMapPackage,
};

/** Registry lookup — a mapId absent here is NOT_REGISTERED (the
 *  mount path refuses before any validation runs, G59). */
export function getRegisteredPackage(mapId: string): MapPackage | undefined {
  const pkg = MAP_PACKAGES[mapId];
  if (pkg === undefined) return undefined;
  return pkg;
}

export function listRegisteredMaps(): string[] {
  return Object.keys(MAP_PACKAGES);
}
