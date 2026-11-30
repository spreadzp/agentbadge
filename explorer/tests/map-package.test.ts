/**
 * SLICE-268-02 — MapPackage schema boundary: strictObject everywhere
 * (undeclared fields fail loudly), GEO parses but is compat-refused
 * (not schema-refused), coordinate ranges and asset refs bounded in
 * the schema itself.
 */
import { describe, expect, it } from "vitest";
import { ASSET_REF, MapPackageSchema } from "../lib/map-package";
import { validPackage } from "./fixtures/package";

describe("MapPackageSchema", () => {
  it("parses a valid package", () => {
    const r = MapPackageSchema.safeParse(validPackage());
    expect(r.success).toBe(true);
  });

  it("rejects an undeclared top-level field (strictObject)", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({ trustOverride: { markVerified: true } }),
    );
    expect(r.success).toBe(false);
  });

  it("rejects an undeclared nested field", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({
        scene: { injectScript: "x" },
      }),
    );
    expect(r.success).toBe(false);
  });

  it("GEO coordinate space is schema-valid (compat refuses it, not the schema)", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({
        coordinateSpace: { type: "GEO", crs: "EPSG:4326" },
      }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects coordinates outside the bounded range", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({
        scene: { positions: [{ slotId: "far", x: 99999, y: 0 }] },
      }),
    );
    expect(r.success).toBe(false);
  });

  it("rejects an empty supportedReality", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({ bindings: { supportedReality: [] } }),
    );
    expect(r.success).toBe(false);
  });

  it("asset refs must live under /maps-assets/ — no URLs, no bare paths", () => {
    expect(ASSET_REF.test("/maps-assets/icons/hub.png")).toBe(true);
    expect(ASSET_REF.test("https://cdn.example.com/x.png")).toBe(false);
    expect(ASSET_REF.test("/etc/passwd")).toBe(false);
    expect(ASSET_REF.test("maps-assets/x.png")).toBe(false);
    const r = MapPackageSchema.safeParse(
      validPackage({
        scene: {
          background: {
            kind: "asset",
            asset: "https://evil.example.com/bg.png",
          },
        },
      }),
    );
    expect(r.success).toBe(false);
  });
});
