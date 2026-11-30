/**
 * EPIC-268 / SLICE-268-01 — Map mount contract (D-266-24 shape;
 * package pipeline lands in 268-02, adapter iface in 268-03).
 *
 * `mountMap(mapId)` asks the platform for a map and gets either a
 * mounted handle or a typed refusal — never a white screen. v1 mounts
 * the API-served map descriptor (ref + coordinateSpace +
 * interpretation + servedSourceTypes): the compat matrix checks
 * shellApiVersion ↔ shell, schemaVersion ↔ contract, and
 * coordinateSpace.type against what this shell can actually draw.
 *
 * adapterId is the v1 builtin adapter slot derived from the map's
 * served source set (`builtin:shipment`, `builtin:process-demo-task`,
 * `builtin:composite:*` for mixed) — package-declared bindings take
 * this over when the registry lands (268-02/03).
 */
import {
  EXPLORER_SCHEMA_VERSION,
  ExplorerMapDescriptorSchema,
  type ExplorerMapDescriptor,
} from "./contract";

/** Shell API versions this shell can mount — the compatibility matrix
 *  (r4): current schema supported; unknown/breaking → reject. */
export const SUPPORTED_SHELL_API_VERSIONS = ["shell.v1"] as const;

export const MOUNT_ERROR_CODES = [
  "MAP_NOT_FOUND",
  "INVALID_DESCRIPTOR",
  "INCOMPATIBLE_SHELL_API",
  "UNSUPPORTED_SCHEMA_VERSION",
  "UNSUPPORTED_COORDINATE_SPACE",
  "API_UNAVAILABLE",
] as const;
export type MountErrorCode = (typeof MOUNT_ERROR_CODES)[number];

export interface MountCompat {
  shellApiVersion: string;
  schemaVersion: string;
  coordinateSpace: string;
}

export type MountResult =
  | {
      ok: true;
      manifest: ExplorerMapDescriptor;
      adapterId: string;
      compat: MountCompat;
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

/** Compat matrix — single place that decides mount/refuse (r4). */
export function compatCheck(map: ExplorerMapDescriptor): MountCompat | MountError {
  if (!SUPPORTED_SHELL_API_VERSIONS.includes(map.ref.shellApiVersion as never)) {
    return new MountError(
      "INCOMPATIBLE_SHELL_API",
      `map requires shell api "${map.ref.shellApiVersion}"; ` +
        `this shell supports ${SUPPORTED_SHELL_API_VERSIONS.join(", ")}`,
    );
  }
  if (map.ref.schemaVersion !== EXPLORER_SCHEMA_VERSION) {
    return new MountError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `map schema "${map.ref.schemaVersion}" ≠ contract ${EXPLORER_SCHEMA_VERSION}`,
    );
  }
  if (map.coordinateSpace.type !== "SCHEMATIC") {
    return new MountError(
      "UNSUPPORTED_COORDINATE_SPACE",
      `coordinate space "${map.coordinateSpace.type}" is reserved ` +
        "but not renderable by this shell (v1 draws SCHEMATIC only)",
    );
  }
  return {
    shellApiVersion: map.ref.shellApiVersion,
    schemaVersion: map.ref.schemaVersion,
    coordinateSpace: map.coordinateSpace.type,
  };
}

const adapterIdFor = (served: readonly string[]): string =>
  served.length === 1
    ? `builtin:${served[0]}`
    : `builtin:composite:${[...served].sort().join("+")}`;

/**
 * Ask the shell to mount a map. `fetchDescriptor` is injectable —
 * the server page passes the SSR fetcher; tests can pass fixtures.
 */
export async function mountMap(
  mapId: string,
  fetchDescriptor: (
    id: string,
  ) => Promise<{ map: ExplorerMapDescriptor }>,
): Promise<MountResult> {
  let payload: { map: ExplorerMapDescriptor };
  try {
    payload = await fetchDescriptor(mapId);
  } catch (err) {
    if (err instanceof MountError) throw err;
    const code =
      err instanceof Error && "code" in err
        ? String((err as { code?: unknown }).code)
        : "UNAVAILABLE";
    return {
      ok: false,
      reason: code === "NOT_FOUND" ? "MAP_NOT_FOUND" : "API_UNAVAILABLE",
      message:
        code === "NOT_FOUND"
          ? `unknown map ${mapId}`
          : `could not load map ${mapId}: ${err instanceof Error ? err.message : "fetch failed"}`,
    };
  }
  const parsed = ExplorerMapDescriptorSchema.safeParse(payload.map);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "INVALID_DESCRIPTOR",
      message: `map descriptor failed contract parse: ${parsed.error.issues
        .map((i) => i.path.join(".") || i.code)
        .slice(0, 3)
        .join(", ")}`,
    };
  }
  const compat = compatCheck(parsed.data);
  if (compat instanceof MountError) {
    return { ok: false, reason: compat.reason, message: compat.message };
  }
  return {
    ok: true,
    manifest: parsed.data,
    adapterId: adapterIdFor(parsed.data.servedSourceTypes),
    compat,
  };
}
