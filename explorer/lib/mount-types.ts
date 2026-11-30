/**
 * EPIC-268 — mount contract types shared by the descriptor path
 * (268-01) and the package pipeline (268-02). Kept dependency-free
 * so limits/registry modules can raise MountError without cycles.
 */

/** Shell API versions this shell can mount — the compatibility matrix
 *  (r4): current schema supported; unknown/breaking → reject. */
export const SUPPORTED_SHELL_API_VERSIONS = ["shell.v1"] as const;

export const MOUNT_ERROR_CODES = [
  "MAP_NOT_FOUND",
  "MAP_NOT_REGISTERED",
  "INVALID_DESCRIPTOR",
  "INVALID_PACKAGE",
  "INCOMPATIBLE_SHELL_API",
  "UNSUPPORTED_SCHEMA_VERSION",
  "UNSUPPORTED_COORDINATE_SPACE",
  "UNKNOWN_ADAPTER",
  "PACKAGE_OVERSIZE",
  "TOO_MANY_OBJECTS",
  "URL_NOT_ALLOWED",
  "UNKNOWN_ASSET_TYPE",
  "TEXT_TOO_LONG",
  "API_UNAVAILABLE",
] as const;
export type MountErrorCode = (typeof MOUNT_ERROR_CODES)[number];

export interface MountCompat {
  shellApiVersion: string;
  schemaVersion: string;
  coordinateSpace: string;
}

/** Normalized mount view — same shape whether the map came from the
 *  API descriptor (268-01) or a registered package (268-02). */
export interface MountedManifest {
  mapId: string;
  version: string;
  shellApiVersion: string;
  schemaVersion: string;
  title?: string;
  description?: string;
  coordinateSpace: {
    id: string;
    type: string;
    crs?: string;
    contentInterpretation: string;
  };
  /** Canonical projections this mount serves (descriptor's
   *  servedSourceTypes, or [bindings.projectionType] for packages). */
  servedSourceTypes: string[];
  /** Package-only reference marking (268-07) — INTERNAL+FIXTURE
   *  packages carry all three; the surface renders a permanent
   *  REFERENCE strip. Absent for API-descriptor mounts. */
  mapType?: "PUBLIC" | "REFERENCE";
  visibility?: "PUBLIC" | "INTERNAL";
  dataOrigin?: "LIVE" | "FIXTURE";
}

export type MountResult =
  | {
      ok: true;
      manifest: MountedManifest;
      adapterId: string;
      compat: MountCompat;
      via: "package" | "api";
      /** Package-only scene/presentation config (renderer input,
       *  268-04). Absent for API-descriptor mounts. */
      scene?: import("./map-package").MapScene;
      presentation?: import("./map-package").MapPresentation;
      honestyPolicy?: import("./map-package").HonestyPolicy;
    }
  | { ok: false; reason: MountErrorCode; message: string };

export class MountError extends Error {
  constructor(
    readonly reason: MountErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MountError";
  }
}
