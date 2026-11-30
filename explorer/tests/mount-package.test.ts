/**
 * SLICE-268-02 — package mount pipeline (r4 Q3): limits → schema →
 * compat → adapter-resolve → mount, every failure a typed refusal.
 * The registered reference package must mount end-to-end through the
 * real pipeline (G58); the refusal matrix uses authored fixtures.
 */
import { describe, expect, it } from "vitest";
import { mountMap, mountPackage } from "../lib/mount-package";
import { getRegisteredPackage } from "../registry/maps";
import { PACKAGE_MAX_BYTES } from "../lib/package-limits";
import { validPackage } from "./fixtures/package";
import type { ExplorerMapDescriptor } from "../lib/contract";

const fetchNever = async () => {
  throw Object.assign(new Error("should not be fetched"), {
    code: "NOT_FOUND",
  });
};

describe("mountPackage — pipeline refusals", () => {
  it("mounts a valid package end-to-end (via=package)", () => {
    const r = mountPackage(validPackage());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.via).toBe("package");
      expect(r.adapterId).toBe("builtin:shipment");
      expect(r.manifest.mapId).toBe("pkg-map");
      expect(r.manifest.servedSourceTypes).toEqual(["shipment"]);
      expect(r.scene?.positions.length).toBe(1);
      expect(r.honestyPolicy?.evidenceVisibility).toBe("REFS_AND_HASH");
    }
  });

  it("schema violation → INVALID_PACKAGE", () => {
    const r = mountPackage(
      validPackage({ bindings: { supportedReality: [] } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("INVALID_PACKAGE");
  });

  it("incompatible shellApiVersion → INCOMPATIBLE_SHELL_API", () => {
    const r = mountPackage(
      validPackage({ manifest: { shellApiVersion: "shell.v9" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("INCOMPATIBLE_SHELL_API");
  });

  it("wrong schemaVersion → UNSUPPORTED_SCHEMA_VERSION", () => {
    const r = mountPackage(
      validPackage({ manifest: { schemaVersion: "explorer.v2" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("GEO space → UNSUPPORTED_COORDINATE_SPACE (schema passes)", () => {
    const r = mountPackage(
      validPackage({ coordinateSpace: { type: "GEO", crs: "EPSG:4326" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("UNSUPPORTED_COORDINATE_SPACE");
  });

  it("unregistered adapterId → UNKNOWN_ADAPTER (never executed)", () => {
    const r = mountPackage(
      validPackage({ bindings: { adapterId: "external:cdn-evil" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("UNKNOWN_ADAPTER");
  });

  it("arbitrary URL in any string field → URL_NOT_ALLOWED", () => {
    const r = mountPackage(
      validPackage({
        manifest: { description: "see https://evil.example.com/docs" },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("URL_NOT_ALLOWED");
  });

  it("asset ref with non-whitelisted extension → UNKNOWN_ASSET_TYPE", () => {
    // Extension whitelist is a LIMITS concern — the schema regex only
    // constrains the path shape, so a .exe path parses and is refused
    // by the deep limits check.
    const r = mountPackage(
      validPackage({
        scene: {
          background: { kind: "asset", asset: "/maps-assets/x.exe" },
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("UNKNOWN_ASSET_TYPE");
  });

  it("over-cap object counts → TOO_MANY_OBJECTS", () => {
    const r = mountPackage(
      validPackage({
        scene: {
          positions: Array.from({ length: 600 }, (_, i) => ({
            slotId: `s${i}`,
            x: 0,
            y: 0,
          })),
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("TOO_MANY_OBJECTS");
  });

  it("oversized serialized package → PACKAGE_OVERSIZE", () => {
    // 512 in-cap positions with max-length labels ≈ >64KB serialized.
    const r = mountPackage(
      validPackage({
        scene: {
          positions: Array.from({ length: 512 }, (_, i) => ({
            slotId: `slot-${i}-${"x".repeat(40)}`,
            x: 0,
            y: 0,
            label: "L".repeat(120),
          })),
        },
      }),
    );
    expect(JSON.stringify(validPackage()).length).toBeLessThan(
      PACKAGE_MAX_BYTES,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("PACKAGE_OVERSIZE");
  });
});

describe("mountMap — registry-first unified entry", () => {
  it("registered map mounts via package pipeline, never hits the API", async () => {
    const pkg = getRegisteredPackage("reference-map");
    expect(pkg).toBeDefined();
    const r = await mountMap("reference-map", { fetchDescriptor: fetchNever });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.via).toBe("package");
      expect(r.adapterId).toBe(pkg!.bindings.adapterId);
      expect(r.scene?.positions.length).toBeGreaterThan(0);
    }
  });

  it("unregistered id falls back to the API-descriptor path", async () => {
    const desc: ExplorerMapDescriptor = {
      ref: {
        mapId: "api-map",
        version: "0.1.0",
        shellApiVersion: "shell.v1",
        schemaVersion: "explorer.v1",
      },
      coordinateSpace: { id: "cs-1", type: "SCHEMATIC" },
      contentInterpretation: "ABSTRACT",
      servedSourceTypes: ["process-demo-task"],
    };
    const r = await mountMap("api-map", {
      fetchDescriptor: async () => ({ map: desc }),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.via).toBe("api");
      expect(r.adapterId).toBe("builtin:process-demo-task");
    }
  });

  it("unregistered + API 404 → MAP_NOT_FOUND", async () => {
    const r = await mountMap("ghost", { fetchDescriptor: fetchNever });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("MAP_NOT_FOUND");
  });
});
