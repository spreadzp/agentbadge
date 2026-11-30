/**
 * SLICE-268-01 — mount contract: the compat matrix is the single
 * place that decides mount/refuse (r4). Refusals are typed MountError
 * reasons, never a thrown white screen. 268-02 normalized the
 * manifest shape; descriptor-path coverage lives here, package
 * pipeline coverage in mount-package.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  compatCheck,
  mountViaApiDescriptor,
  MountError,
  SUPPORTED_SHELL_API_VERSIONS,
} from "../lib/mount";
import type { ExplorerMapDescriptor } from "../lib/contract";

const desc = (
  over: Partial<ExplorerMapDescriptor> = {},
  refOver: Partial<ExplorerMapDescriptor["ref"]> = {},
): ExplorerMapDescriptor => ({
  ref: {
    mapId: "m1",
    version: "0.1.0",
    shellApiVersion: "shell.v1",
    schemaVersion: "explorer.v1",
    ...refOver,
  },
  coordinateSpace: { id: "cs-1", type: "SCHEMATIC" },
  contentInterpretation: "ABSTRACT",
  servedSourceTypes: ["shipment"],
  ...over,
});

const compatOf = (m: ExplorerMapDescriptor) =>
  compatCheck({
    shellApiVersion: m.ref.shellApiVersion,
    schemaVersion: m.ref.schemaVersion,
    coordinateSpaceType: m.coordinateSpace.type,
  });

const fetchOk = (m: ExplorerMapDescriptor) => async () => ({ map: m });

describe("compatCheck — mount/refuse matrix", () => {
  it("mounts a supported SCHEMATIC map", () => {
    const c = compatOf(desc());
    expect(c).not.toBeInstanceOf(MountError);
  });

  it("refuses unknown shellApiVersion (INCOMPATIBLE_SHELL_API)", () => {
    const c = compatOf(desc({}, { shellApiVersion: "shell.v99" }));
    expect(c).toBeInstanceOf(MountError);
    if (c instanceof MountError)
      expect(c.reason).toBe("INCOMPATIBLE_SHELL_API");
    expect(SUPPORTED_SHELL_API_VERSIONS).toContain("shell.v1");
  });

  it("refuses schema drift (UNSUPPORTED_SCHEMA_VERSION)", () => {
    const c = compatOf(desc({}, { schemaVersion: "explorer.v9" }));
    expect(c).toBeInstanceOf(MountError);
    if (c instanceof MountError)
      expect(c.reason).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("refuses GEO space — reserved, not drawable in v1", () => {
    const c = compatOf(
      desc({ coordinateSpace: { id: "g", type: "GEO", crs: "EPSG:4326" } }),
    );
    expect(c).toBeInstanceOf(MountError);
    if (c instanceof MountError)
      expect(c.reason).toBe("UNSUPPORTED_COORDINATE_SPACE");
  });
});

describe("mountViaApiDescriptor — typed refusal, never a throw", () => {
  it("returns adapterId derived from served sources (v1 builtin slot)", async () => {
    const r = await mountViaApiDescriptor("m1", fetchOk(desc()));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.via).toBe("api");
      expect(r.adapterId).toBe("builtin:shipment");
      expect(r.manifest.mapId).toBe("m1");
    }
    const mixed = await mountViaApiDescriptor(
      "m2",
      fetchOk(desc({ servedSourceTypes: ["process-demo-task", "shipment"] })),
    );
    expect(mixed.ok && mixed.adapterId).toBe(
      "builtin:composite:process-demo-task+shipment",
    );
  });

  it("map 404 → MAP_NOT_FOUND", async () => {
    const r = await mountViaApiDescriptor("nope", async () => {
      throw Object.assign(new Error("nope"), { code: "NOT_FOUND" });
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("MAP_NOT_FOUND");
  });

  it("descriptor that fails contract parse → INVALID_DESCRIPTOR", async () => {
    const bad = { ref: { mapId: "x" } } as unknown as ExplorerMapDescriptor;
    const r = await mountViaApiDescriptor("x", fetchOk(bad));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("INVALID_DESCRIPTOR");
  });

  it("fetch failure → API_UNAVAILABLE (not a crash)", async () => {
    const r = await mountViaApiDescriptor("m", async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("API_UNAVAILABLE");
  });
});
