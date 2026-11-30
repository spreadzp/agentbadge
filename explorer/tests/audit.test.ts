/**
 * SLICE-268-08 — audit tests: injection/refusal/boundary checks run
 * on REAL production fixtures (captured 2026-11-30 from
 * agentbadge.xyz /api/explorer/*), not only authored stubs — the
 * 267-05 lesson: whitelist only works when every level is schema-
 * declared, and the scan must see the payloads prod actually sends.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ExplorerProcessDetailSchema,
  ExplorerProcessSchema,
  WorldViewSchema,
  ExplorerMapDescriptorSchema,
  type ExplorerProcess,
} from "../lib/contract";
import { cleanText, safeHref } from "../lib/format";
import { mountPackage } from "../lib/mount-package";
import { MapPackageSchema } from "../lib/map-package";
import { validPackage } from "./fixtures/package";
import { runAdapter } from "../lib/adapter";
import { resolveAdapter } from "../lib/adapter-registry";
import { detailToScene } from "../lib/detail-scene";
import { replayState } from "../lib/replay";
import { filterModel, matchScene } from "../lib/iso";
import { SceneModelSchema } from "../lib/scene-model";
import { bannerAxesFor, trustLine } from "../lib/trust-chrome";
import { ExplorerApiError, isStaleSnapshot, parseEnvelope } from "../lib/api";
import { z } from "zod";

const live = (f: string) =>
  JSON.parse(
    readFileSync(join(__dirname, "fixtures", "live", f), "utf8"),
  ) as Record<string, unknown>;

const CTX = {
  viewMode: "LIVE" as const,
  reality: "PHYSICAL" as const,
  environment: "TESTNET" as const,
  operatingMode: "LIVE" as const,
};

describe("live fixtures — contract parse (drift regression)", () => {
  it("worlds + map descriptor + cards + detail + timeline all parse", () => {
    const worlds = live("worlds.json");
    for (const w of worlds.worlds as unknown[]) {
      expect(WorldViewSchema.safeParse(w).success).toBe(true);
    }
    expect(
      ExplorerMapDescriptorSchema.safeParse(live("maps_pof-map.json").map)
        .success,
    ).toBe(true);
    const cards = live("maps_pof-map_processes.json").processes as unknown[];
    expect(cards.length).toBeGreaterThan(0);
    for (const c of cards) {
      expect(ExplorerProcessSchema.safeParse(c).success).toBe(true);
    }
    const detail = live("processes_dogfood-1794151620383.json");
    expect(
      ExplorerProcessDetailSchema.safeParse(detail.process).success,
    ).toBe(true);
  });
});

describe("XSS/content surface (F-1)", () => {
  it("unsafe verifyUrl schemes never become hrefs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "http://insecure.example.com/x", // http: withheld — https only
      "//protocol-relative.example.com",
      "not a url at all",
      "HTTPS-JUNK-not-url",
    ]) {
      expect(safeHref(bad)).toBeUndefined();
    }
    expect(safeHref("https://scan.testnet.arc.dev/tx/0xabc")).toBe(
      "https://scan.testnet.arc.dev/tx/0xabc",
    );
  });

  it("schema-declared keys only — undeclared fields are stripped", () => {
    const card = (
      live("maps_pof-map_processes.json").processes as unknown[]
    )[0];
    const poisoned = { ...(card as object), onerror: "alert(1)" };
    // z.object strips undeclared keys on parse — they can never
    // passthrough into the view layer (F-1 lesson from 267-05:
    // whitelist works because only declared keys survive).
    const r = ExplorerProcessSchema.safeParse(poisoned);
    expect(r.success).toBe(true);
    if (r.success) {
      expect("onerror" in r.data).toBe(false);
    }
  });
});

describe("package refusal matrix — injection attempts", () => {
  it("URL smuggled into a label → URL_NOT_ALLOWED", () => {
    const r = mountPackage(
      validPackage({
        scene: {
          positions: [
            { slotId: "a", x: 0, y: 0, label: "click https://evil.io" },
          ],
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("URL_NOT_ALLOWED");
  });

  it("asset path traversal / double extension → UNKNOWN_ASSET_TYPE", () => {
    for (const asset of [
      "/maps-assets/../../etc/passwd.png", // traversal (F-2)
      "/maps-assets/x.png.exe", // double extension
      "/maps-assets/x.PNG.exe.png.exe", // casing + double ext
      "/maps-assets/dir//gap.png", // doubled separator
    ]) {
      const r = mountPackage(
        validPackage({
          scene: { background: { kind: "asset", asset } },
        }),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("UNKNOWN_ASSET_TYPE");
    }
    // …while a clean whitelisted asset still mounts
    expect(
      mountPackage(
        validPackage({
          scene: { background: { kind: "asset", asset: "/maps-assets/bg.png" } },
        }),
      ).ok,
    ).toBe(true);
  });

  it("control-char/oversized label → TEXT_TOO_LONG or schema fail", () => {
    const r = mountPackage(
      validPackage({
        scene: {
          positions: [
            { slotId: "a", x: 0, y: 0, label: "x".repeat(600) },
          ],
        },
      }),
    );
    expect(r.ok).toBe(false);
  });
});

describe("canonical data is never mutated by presentation ops", () => {
  it("replayState / filterModel / detailToScene leave inputs intact", () => {
    const parsed = ExplorerProcessDetailSchema.parse(
      live("processes_dogfood-1794151620383.json").process,
    );
    const detail = parsed;
    const before = JSON.stringify(detail);
    for (let i = 0; i < 5; i++) replayState(detail, i);
    detailToScene(detail);
    expect(JSON.stringify(detail)).toBe(before);

    const scene = detailToScene(detail);
    const modelBefore = JSON.stringify(scene.model);
    filterModel(scene.model, {
      nodeTypes: new Set(["step"]),
      query: "zzz",
    });
    expect(JSON.stringify(scene.model)).toBe(modelBefore);
  });

  it("adapter on live cards → schema-valid model, canonical sourceRefs", () => {
    const cards = live("maps_pof-map_processes.json")
      .processes as ExplorerProcess[];
    const run = runAdapter(
      resolveAdapter("builtin:shipment")!,
      { kind: "process-cards", cards },
      CTX,
    );
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(SceneModelSchema.safeParse(run.model).success).toBe(true);
    for (const [i, n] of run.model.nodes.entries()) {
      expect(n.sourceRef).toEqual(cards[i]!.sourceRef);
    }
  });
});

// ─── 268-08 Arc review regression coverage ────────────────────────

describe("M-8 — contradictory trust axes are contract drift", () => {
  it("top-level axes disagreeing with trust.* fail the parse", () => {
    const card = (
      live("maps_pof-map_processes.json").processes as unknown[]
    )[0] as Record<string, unknown>;
    const drift = {
      ...card,
      trust: { ...(card.trust as object), operatingMode: "SIMULATION" },
    };
    const r = ExplorerProcessSchema.safeParse(drift);
    expect(r.success).toBe(false);
    // prod data passes — the refine holds on real payloads
    expect(ExplorerProcessSchema.safeParse(card).success).toBe(true);
  });

  it("non-https verifyUrl is drift at the contract level", () => {
    const detail = live("processes_dogfood-1794151620383.json")
      .process as Record<string, unknown>;
    const steps = detail.steps as Record<string, unknown>[];
    const drift = {
      ...detail,
      steps: [
        {
          ...steps[0],
          evidence: [
            { type: "x", hash: "h", verifyUrl: "javascript:alert(1)" },
          ],
        },
        ...steps.slice(1),
      ],
    };
    expect(ExplorerProcessDetailSchema.safeParse(drift).success).toBe(false);
  });

  it("duplicate stepIds / timeline ordinals are drift", () => {
    const detail = live("processes_dogfood-1794151620383.json")
      .process as Record<string, unknown>;
    const steps = detail.steps as Record<string, unknown>[];
    const dupStep = { ...detail, steps: [steps[0], steps[0]] };
    expect(ExplorerProcessDetailSchema.safeParse(dupStep).success).toBe(false);
    const tl = detail.timeline as Record<string, unknown>[];
    const dupOrd = { ...detail, timeline: [tl[0], tl[0]] };
    expect(ExplorerProcessDetailSchema.safeParse(dupOrd).success).toBe(false);
  });
});

describe("H-1 — fixture marking is code-bound, not self-declared", () => {
  it("builtin:fixture without the REFERENCE trio → INVALID_PACKAGE", () => {
    for (const manifest of [
      {}, // no marking at all
      { mapType: "PUBLIC" as const },
      { mapType: "REFERENCE" as const, visibility: "INTERNAL" as const }, // dataOrigin missing
      {
        mapType: "REFERENCE" as const,
        visibility: "INTERNAL" as const,
        dataOrigin: "LIVE" as const, // explicit lie
      },
    ]) {
      const r = mountPackage(
        validPackage({ manifest, bindings: { adapterId: "builtin:fixture" } }),
      );
      expect(r.ok, JSON.stringify(manifest)).toBe(false);
      if (!r.ok) expect(r.reason).toBe("INVALID_PACKAGE");
    }
  });

  it("fixture adapter declares its own dataOrigin — composite propagates it", () => {
    expect(resolveAdapter("builtin:fixture")?.dataOrigin).toBe("FIXTURE");
    const comp = resolveAdapter("builtin:composite:shipment+fixture");
    expect(comp?.dataOrigin).toBe("FIXTURE");
    // non-fixture adapters declare nothing — no false marks
    expect(resolveAdapter("builtin:shipment")?.dataOrigin).toBeUndefined();
  });

  it("banner axes: FIXTURE wins every other axis", () => {
    const line = trustLine(
      bannerAxesFor([], { viewMode: "LIVE", dataOrigin: "FIXTURE" }),
    );
    expect(line.recorded).toBe(true);
    expect(line.headline).toContain("fixture");
    expect(line.chips.map((c) => c.label)).toContain("FIXTURE DATA");
  });
});

describe("H-3 — banner axes come from observed data only", () => {
  it("no cards → UNKNOWN axes, never invented LIVE/PHYSICAL", () => {
    const axes = bannerAxesFor([], { viewMode: "LIVE" });
    expect(axes.reality).toBe("UNKNOWN");
    expect(axes.environment).toBe("UNKNOWN");
    expect(axes.operatingMode).toBe("UNKNOWN");
    const line = trustLine(axes);
    // an unconfirmed view gets the warn tone, not a confident live look
    expect(line.recorded).toBe(true);
    expect(line.chips.map((c) => c.label)).toContain("UNKNOWN");
  });

  it("disagreeing cards → MIXED, never silently first-card-wins", () => {
    const cards = live("maps_pof-map_processes.json")
      .processes as ExplorerProcess[];
    const mixed = [
      cards[0]!,
      { ...cards[0]!, operatingMode: "SIMULATION" as const },
    ];
    const axes = bannerAxesFor(mixed);
    expect(axes.operatingMode).toBe("MIXED");
    const line = trustLine(axes);
    expect(line.chips.map((c) => c.label)).toContain("MIXED");
    expect(line.headline).toContain("per-object");
  });
});

describe("M-2 — filters dim, never remove", () => {
  it("matchScene keeps the full model; non-matches leave activeIds", () => {
    const scene = detailToScene(
      ExplorerProcessDetailSchema.parse(
        live("processes_dogfood-1794151620383.json").process,
      ),
    );
    const m = matchScene(scene.model, {
      nodeTypes: new Set(),
      query: "no-such-entity-zzz",
    });
    expect(m.filtering).toBe(true);
    expect(m.nodeIds.size).toBe(0);
    expect(m.activeIds.size).toBe(0);
    // the model itself is untouched — every entity still exists
    expect(scene.model.nodes.length).toBeGreaterThan(0);
  });
});

describe("M-5 — package URL scan sees keys, schemes, prefix-bypasses", () => {
  it("URL in an object KEY is scanned like a value", () => {
    const r = mountPackage(
      validPackage({
        presentation: {
          edgeStyles: { "https://evil.io/x": { stroke: "#aabbcc" } },
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("URL_NOT_ALLOWED");
  });

  it("vbscript:/blob:/protocol-relative strings are URLs", () => {
    for (const value of [
      "vbscript:msgbox(1)",
      "blob:https://x/1",
      "//evil.example.com/x",
    ]) {
      const r = mountPackage(
        validPackage({ manifest: { description: value } }),
      );
      expect(r.ok, value).toBe(false);
      if (!r.ok) expect(r.reason).toBe("URL_NOT_ALLOWED");
    }
  });

  it("/maps-assets/ prefix alone is not an exemption — junk still refused", () => {
    const r = mountPackage(
      validPackage({
        manifest: { description: "/maps-assets/../../etc/x.png" },
      }),
    );
    expect(r.ok).toBe(false);
  });
});

describe("schema hardening (nits) — colors, camera bounds", () => {
  it("color tokens are exactly #rrggbb — 3/8-digit forms rejected", () => {
    for (const stroke of ["#abc", "#aabbccdd", "red", "#aabbcc"]) {
      const ok = MapPackageSchema.safeParse(
        validPackage({
          presentation: { edgeStyles: { handoff: { stroke } } },
        }),
      ).success;
      expect(ok, stroke).toBe(stroke === "#aabbcc");
    }
  });

  it("inverted camera bounds fail the schema", () => {
    const r = MapPackageSchema.safeParse(
      validPackage({
        scene: {
          camera: {
            preset: "ISO_2_5D" as const,
            pan: { minX: 10, maxX: -10, minY: 0, maxY: 5 },
          },
        },
      }),
    );
    expect(r.success).toBe(false);
  });
});

describe("M-7 — honest error taxonomy + stale snapshots", () => {
  const snap = {
    snapshotVersion: "v1",
    generatedAt: "2026-11-30T10:00:00Z",
    consistency: "CONSISTENT",
  };

  it("non-JSON body → CONTRACT_DRIFT, not 'unreachable'", async () => {
    await expect(
      parseEnvelope(new Response("<html>oops</html>", { status: 200 }), z.object({})),
    ).rejects.toThrow(ExplorerApiError);
    await expect(
      parseEnvelope(new Response("nope", { status: 200 }), z.object({})),
    ).rejects.toMatchObject({ code: "CONTRACT_DRIFT" });
  });

  it("schema-failing payload → CONTRACT_DRIFT (no schema paths in the message)", async () => {
    const body = JSON.stringify({ ...snap, snapshot: snap, bogus: true });
    // inner schema requires a 'processes' array — 'bogus' fails it
    const inner = z.object({ processes: z.array(z.string()) });
    await expect(
      parseEnvelope(
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        inner,
      ),
    ).rejects.toMatchObject({ code: "CONTRACT_DRIFT" });
    try {
      await parseEnvelope(new Response(body, { status: 200 }), inner);
      expect.unreachable("must throw");
    } catch (e) {
      expect((e as Error).message).not.toContain("processes");
    }
  });

  it("older snapshots never replace newer data (monotonic guard)", () => {
    const newer = {
      snapshotVersion: "v2",
      generatedAt: "2026-11-30T11:00:00Z",
      consistency: "CONSISTENT" as const,
    };
    const older = {
      snapshotVersion: "v1",
      generatedAt: "2026-11-30T09:00:00Z",
      consistency: "CONSISTENT" as const,
    };
    expect(isStaleSnapshot(newer, older)).toBe(true);
    expect(isStaleSnapshot(older, newer)).toBe(false);
    expect(
      isStaleSnapshot(
        { ...newer, appliedThroughSeq: "50" },
        { ...newer, appliedThroughSeq: "49" },
      ),
    ).toBe(true);
  });
});

describe("nits — cleanText strips control/format chars", () => {
  it("zero-width/bidi marks never reach the DOM", () => {
    expect(cleanText("veri\u200Bfied")).toBe("verified");
    expect(cleanText("a\u202Eb")).toBe("ab");
    expect(cleanText("x\u0000y")).toBe("xy");
  });
});
