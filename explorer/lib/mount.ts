/**
 * EPIC-268 — Map mount contract (D-266-24 shape).
 *
 * Two mount surfaces share one normalized result (mount-types.ts):
 * - API-descriptor mount (268-01): the platform serves a map
 *   descriptor; the compat matrix decides mount/refuse; adapterId is
 *   the builtin slot derived from servedSourceTypes.
 * - Package mount (268-02, mount-package.ts): a registered repo
 *   package runs limits → schema → compat → adapter-resolve.
 *
 * `mountMap(mapId)` (mount-package.ts) is the unified entry: package
 * registry first, API descriptor as fallback — never a white screen.
 */
import { isRegisteredAdapter, resolveAdapter } from "./adapter-registry";
import {
  EXPLORER_SCHEMA_VERSION,
  ExplorerMapDescriptorSchema,
  type ExplorerMapDescriptor,
} from "./contract";
import {
  MountError,
  SUPPORTED_SHELL_API_VERSIONS,
  type MountCompat,
  type MountResult,
} from "./mount-types";

export {
  MOUNT_ERROR_CODES,
  MountError,
  SUPPORTED_SHELL_API_VERSIONS,
} from "./mount-types";
export type {
  MountCompat,
  MountErrorCode,
  MountedManifest,
  MountResult,
} from "./mount-types";

/** Compat matrix — single place that decides mount/refuse (r4).
 *  Takes plain fields so the descriptor path and the package
 *  pipeline share it. */
export function compatCheck(input: {
  shellApiVersion: string;
  schemaVersion: string;
  coordinateSpaceType: string;
}): MountCompat | MountError {
  if (
    !SUPPORTED_SHELL_API_VERSIONS.includes(input.shellApiVersion as never)
  ) {
    return new MountError(
      "INCOMPATIBLE_SHELL_API",
      `map requires shell api "${input.shellApiVersion}"; ` +
        `this shell supports ${SUPPORTED_SHELL_API_VERSIONS.join(", ")}`,
    );
  }
  if (input.schemaVersion !== EXPLORER_SCHEMA_VERSION) {
    return new MountError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `map schema "${input.schemaVersion}" ≠ contract ${EXPLORER_SCHEMA_VERSION}`,
    );
  }
  if (input.coordinateSpaceType !== "SCHEMATIC") {
    return new MountError(
      "UNSUPPORTED_COORDINATE_SPACE",
      `coordinate space "${input.coordinateSpaceType}" is reserved ` +
        "but not renderable by this shell (v1 draws SCHEMATIC only)",
    );
  }
  return {
    shellApiVersion: input.shellApiVersion,
    schemaVersion: input.schemaVersion,
    coordinateSpace: input.coordinateSpaceType,
  };
}

const adapterIdFor = (served: readonly string[]): string =>
  served.length === 1
    ? `builtin:${served[0]}`
    : `builtin:composite:${[...served].sort().join("+")}`;

/** Mount a platform-served map descriptor (268-01 path). Injectable
 *  fetcher — the page passes the SSR fetcher, tests pass fixtures. */
export async function mountViaApiDescriptor(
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
  const map = parsed.data;
  const compat = compatCheck({
    shellApiVersion: map.ref.shellApiVersion,
    schemaVersion: map.ref.schemaVersion,
    coordinateSpaceType: map.coordinateSpace.type,
  });
  if (compat instanceof MountError) {
    return { ok: false, reason: compat.reason, message: compat.message };
  }
  // Adapter-resolve (268-03): the derived builtin id must resolve to
  // a trusted registered adapter — a mount that can't transform is
  // refused here, not half-broken in the scene region.
  const adapterId = adapterIdFor(map.servedSourceTypes);
  if (!isRegisteredAdapter(adapterId)) {
    return {
      ok: false,
      reason: "UNKNOWN_ADAPTER",
      message:
        `no trusted adapter registered for "${adapterId}" — mount ` +
        "refused rather than mounted without a transformer",
    };
  }
  return {
    ok: true,
    via: "api",
    manifest: {
      mapId: map.ref.mapId,
      version: map.ref.version,
      shellApiVersion: map.ref.shellApiVersion,
      schemaVersion: map.ref.schemaVersion,
      coordinateSpace: {
        id: map.coordinateSpace.id,
        type: map.coordinateSpace.type,
        ...(map.coordinateSpace.crs
          ? { crs: map.coordinateSpace.crs }
          : {}),
        contentInterpretation: map.contentInterpretation,
      },
      servedSourceTypes: [...map.servedSourceTypes],
      // Adapter-declared data origin wins if the resolved adapter
      // marks itself (e.g. a composite containing fixture — 268-08
      // H-1); API descriptors carry no marking of their own.
      ...(resolveAdapter(adapterId)?.dataOrigin
        ? { dataOrigin: resolveAdapter(adapterId)!.dataOrigin! }
        : {}),
    },
    adapterId,
    compat,
  };
}
