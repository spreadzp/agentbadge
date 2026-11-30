/**
 * SLICE-268-03 — MapAdapter contract + trusted registry (D-266-24,
 * r4 Q2, G48/G50/G51/G52): pure presentation transform, sourceRef on
 * every entity, trust substitution impossible by shape, registry
 * resolves code only, unknown projection → explicit AdapterError.
 */
import { describe, expect, it } from "vitest";
import {
  AdapterError,
  runAdapter,
  type DomainProjection,
  type MapAdapter,
} from "../lib/adapter";
import {
  isRegisteredAdapter,
  listAdapters,
  resolveAdapter,
} from "../lib/adapter-registry";
import { mountViaApiDescriptor } from "../lib/mount";
import { mountPackage } from "../lib/mount-package";
import { SceneModelSchema } from "../lib/scene-model";
import { validPackage } from "./fixtures/package";
import type {
  ExplorerMapDescriptor,
  ExplorerProcess,
  ViewContext,
} from "../lib/contract";

const card = (over: Partial<ExplorerProcess> = {}): ExplorerProcess => ({
  processId: "proc-1",
  sourceRef: { type: "shipment", id: "shp-001" },
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
  status: "IN_PROGRESS",
  trust: {
    reality: "PHYSICAL",
    environment: "TESTNET",
    operatingMode: "LIVE",
    sourceRef: { type: "shipment", id: "shp-001" },
    provenanceStatus: "ASSERTED",
    verificationStatus: "ADVISORY_ONLY",
  },
  ...over,
});

const ctx: ViewContext = {
  viewMode: "LIVE",
  reality: "PHYSICAL",
  environment: "TESTNET",
  operatingMode: "LIVE",
};

const cardsProjection = (
  cards: ExplorerProcess[],
): DomainProjection => ({ kind: "process-cards", cards });

/** Collect every key recursively — used to prove no domain/trust
 *  vocabulary ever leaves an adapter. */
const allKeys = (v: unknown, out: string[] = []): string[] => {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  }
  return out;
};

const DOMAIN_VOCAB =
  /trust|status|verdict|economics|provenance|settlement|reality|environment|operatingMode/i;

describe("runAdapter — presentation-only output", () => {
  it("transforms cards to a schema-valid model; every entity carries sourceRef", () => {
    const adapter = resolveAdapter("builtin:shipment")!;
    const run = runAdapter(
      adapter,
      cardsProjection([card(), card({ processId: "proc-2", sourceRef: { type: "shipment", id: "shp-002" } })]),
      ctx,
    );
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(SceneModelSchema.safeParse(run.model).success).toBe(true);
    const entities = [
      ...run.model.nodes.map((n) => n.sourceRef),
      ...run.model.edges.map((e) => e.sourceRef),
      ...run.model.assets.map((a) => a.sourceRef),
    ];
    expect(entities.length).toBe(2);
    for (const ref of entities) {
      expect(ref.id.length).toBeGreaterThan(0);
      expect(ref.type).toBe("shipment");
    }
  });

  it("output carries zero domain/trust fields (typing invariant, G52)", () => {
    const adapter = resolveAdapter("builtin:shipment")!;
    const run = runAdapter(adapter, cardsProjection([card()]), ctx);
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    const keys = allKeys(run.model);
    const leaked = keys.filter((k) => DOMAIN_VOCAB.test(k));
    expect(leaked).toEqual([]);
  });

  it("a rogue adapter emitting trust fields is rejected at the boundary", () => {
    const rogue: MapAdapter = {
      adapterId: "rogue:trust-writer",
      projectionType: "shipment",
      transform: () => ({
        nodes: [
          {
            nodeId: "n1",
            nodeType: "process",
            label: "x",
            sourceRef: { type: "shipment", id: "s" },
            trust: { verificationStatus: "ACCEPTED" }, // forged
          },
        ],
        edges: [],
        assets: [],
      }),
    };
    const run = runAdapter(rogue, cardsProjection([card()]), ctx);
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.error.code).toBe("TRANSFORM_FAILED");
  });

  it("input is frozen — adapters cannot mutate the canonical projection", () => {
    const mutating: MapAdapter = {
      adapterId: "rogue:mutator",
      projectionType: "shipment",
      transform: (p) => {
        (p as unknown as { cards: unknown[] }).cards.push({}); // throws on frozen
        return { nodes: [], edges: [], assets: [] };
      },
    };
    const run = runAdapter(mutating, cardsProjection([card()]), ctx);
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.error.code).toBe("TRANSFORM_FAILED");
  });

  it("foreign domain type in the projection → PROJECTION_MISMATCH, not silent skip", () => {
    const adapter = resolveAdapter("builtin:shipment")!;
    const foreign = card({
      sourceRef: { type: "process-demo-task", id: "task-1" },
    });
    const run = runAdapter(adapter, cardsProjection([foreign]), ctx);
    expect(run.ok).toBe(false);
    if (!run.ok) {
      expect(run.error).toBeInstanceOf(AdapterError);
      expect(run.error.code).toBe("PROJECTION_MISMATCH");
    }
  });

  it("wrong projection kind → UNSUPPORTED_PROJECTION", () => {
    const adapter = resolveAdapter("builtin:shipment")!;
    const run = runAdapter(
      adapter,
      { kind: "process-detail", detail: {} as never },
      ctx,
    );
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.error.code).toBe("UNSUPPORTED_PROJECTION");
  });
});

describe("AdapterRegistry — code registry only", () => {
  it("resolves registered builtin ids; unknown ids → undefined", () => {
    expect(resolveAdapter("builtin:shipment")).toBeDefined();
    expect(resolveAdapter("builtin:process-demo-task")).toBeDefined();
    expect(resolveAdapter("external:evil")).toBeUndefined();
    expect(resolveAdapter("builtin:nonexistent")).toBeUndefined();
    expect(isRegisteredAdapter("builtin:shipment")).toBe(true);
  });

  it("composite adapterId resolves to a delegating adapter", () => {
    const composite = resolveAdapter(
      "builtin:composite:process-demo-task+shipment",
    );
    expect(composite).toBeDefined();
    const run = runAdapter(
      composite!,
      cardsProjection([
        card(),
        card({
          processId: "p2",
          sourceRef: { type: "process-demo-task", id: "t1" },
        }),
      ]),
      ctx,
    );
    expect(run.ok).toBe(true);
    if (run.ok) expect(run.model.nodes.length).toBe(2);
    expect(
      resolveAdapter("builtin:composite:shipment+nosuch"),
    ).toBeUndefined();
  });

  it("registry contents ship with the app — no package-side code", () => {
    const ids = listAdapters().map((a) => a.adapterId);
    expect(ids).toContain("builtin:shipment");
    // every registered adapterId is a builtin:* slot — the registry
    // is a static Record, there is no load path
    for (const id of ids) expect(id.startsWith("builtin:")).toBe(true);
  });
});

describe("mount — adapter-resolve on both paths", () => {
  const desc = (
    servedSourceTypes: ExplorerMapDescriptor["servedSourceTypes"],
  ): ExplorerMapDescriptor => ({
    ref: {
      mapId: "m",
      version: "0.1.0",
      shellApiVersion: "shell.v1",
      schemaVersion: "explorer.v1",
    },
    coordinateSpace: { id: "cs", type: "SCHEMATIC" },
    contentInterpretation: "ABSTRACT",
    servedSourceTypes,
  });

  it("descriptor mount: single-source derives a registered adapter", async () => {
    const r = await mountViaApiDescriptor("m", async () => ({
      map: desc(["shipment"]),
    }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.adapterId).toBe("builtin:shipment");
  });

  it("descriptor mount: composite derives a resolvable composite", async () => {
    const r = await mountViaApiDescriptor("m", async () => ({
      map: desc(["process-demo-task", "shipment"]),
    }));
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.adapterId).toBe(
        "builtin:composite:process-demo-task+shipment",
      );
  });

  it("package mount: unknown adapterId → UNKNOWN_ADAPTER", () => {
    const r = mountPackage(
      validPackage({ bindings: { adapterId: "external:cdn-evil" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("UNKNOWN_ADAPTER");
  });
});
