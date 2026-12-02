/**
 * SLICE-239-3: Split/Merge operations — one behavioral parity suite over
 * the 239-2 in-memory and PostgreSQL asset repositories. Quantities are
 * exact decimal strings; a test that would pass only through IEEE-754
 * rounding is intentionally included.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  InMemoryAssetStore,
  type AssetStore,
  type Database,
} from "@agentbadge/database";
import {
  ASSET_OPERATION_ERROR,
  mergeAssets,
  splitAsset,
} from "../../src/server/lib/process/asset/operations";
import type { AssetRef } from "../../src/server/lib/process/projections/types";

const HAS_PG = Boolean(process.env.DATABASE_URL);
const RUN = `r${Date.now()}`;
let seq = 0;
const nextSeq = () => ++seq;
const TENANT = `tenant-${RUN}`;

const assetRef = (label: string): AssetRef => ({
  assetType: "physical.batch",
  domain: "supply-chain",
  externalReferences: [
    {
      namespace: "agentbadge:asset-op-test",
      referenceType: label,
      value: `${label}-${RUN}-${nextSeq()}`,
    },
  ],
});

const opRef = (label: string) => ({
  spec: "asset-operation-test/1",
  id: `op-${label}-${RUN}-${nextSeq()}`,
});

function registerParitySuite(label: string, makeStore: () => AssetStore) {
  describe(label, () => {
    let store: AssetStore | undefined;
    const getStore = () => (store ??= makeStore());

    it("split 60kg → 25kg + 35kg writes SPLIT_FROM edges with operationEventRef", async () => {
      const s = getStore();
      const parent = assetRef("parent");
      const left = assetRef("left");
      const right = assetRef("right");
      const operationEventRef = opRef("split-valid");

      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: parent, quantity: "60", unit: "kg" },
        children: [
          { assetRef: left, quantity: "25", unit: "kg" },
          { assetRef: right, quantity: "35", unit: "kg" },
        ],
        operationEventRef,
      }, s);

      expect(result).toMatchObject({ ok: true, operation: "split" });
      if (!result.ok) return;
      expect(result.relationships).toHaveLength(2);
      expect(result.relationships.map((r) => r.relationType)).toEqual([
        "SPLIT_FROM",
        "SPLIT_FROM",
      ]);
      expect(result.relationships.map((r) => r.quantity)).toEqual(["25", "35"]);
      expect(result.relationships.map((r) => r.unit)).toEqual(["kg", "kg"]);
      for (const edge of result.relationships) {
        expect(edge.operationEventRef).toEqual(operationEventRef);
        expect(edge.parentAssetId).toBe(result.assets.parentIds[0]);
      }

      const parentRow = await s.findByRef({
        tenant: TENANT,
        ...parent.externalReferences[0]!,
      });
      expect(parentRow).not.toBeNull();
      expect(parentRow).not.toHaveProperty("quantity");
      expect(parentRow).not.toHaveProperty("unit");
      const children = await s.childrenOf(result.assets.parentIds[0]!);
      expect(children).toHaveLength(2);
    });

    it("decimal conservation is exact: 0.3 = 0.1 + 0.2 without float error", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "0.3", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "0.1", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "0.2", unit: "kg" },
        ],
        operationEventRef: opRef("decimal-exact"),
      }, s);
      expect(result).toMatchObject({ ok: true });
    });

    it("60kg → 20kg + 30kg rejects with ASSET_CONSERVATION_VIOLATION and writes no edges", async () => {
      const s = getStore();
      const parent = assetRef("parent");
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: parent, quantity: "60", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "20", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "30", unit: "kg" },
        ],
        operationEventRef: opRef("bad-conservation"),
      }, s);

      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.CONSERVATION_VIOLATION },
      });
      const parentRow = await s.findByRef({
        tenant: TENANT,
        ...parent.externalReferences[0]!,
      });
      if (parentRow) expect(await s.childrenOf(parentRow.id)).toEqual([]);
    });

    it("operationEventRef is mandatory before any relationship is written", async () => {
      const s = getStore();
      const parent = assetRef("parent");
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: parent, quantity: "1", unit: "kg" },
        children: [{ assetRef: assetRef("child"), quantity: "1", unit: "kg" }],
        operationEventRef: null,
      }, s);

      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.OPERATION_REF_REQUIRED },
      });
      const parentRow = await s.findByRef({
        tenant: TENANT,
        ...parent.externalReferences[0]!,
      });
      expect(parentRow).toBeNull();
    });

    it("operationEventRef is bounded plain JSON: oversize, circular, Date, deep and array-extra refs reject as input", async () => {
      const s = getStore();
      const circular: { id: string; self?: unknown } = { id: "circular" };
      circular.self = circular;
      let deep: unknown = { leaf: true };
      for (let i = 0; i < 40; i++) deep = { next: deep };
      const arrayWithExtra: unknown[] & { extra?: number } = [1];
      arrayWithExtra.extra = 2;

      const cases = [
        {
          label: "oversize",
          ref: { spec: "asset-operation-test/1", id: "oversize", payload: "x".repeat(9000) },
        },
        { label: "circular", ref: circular },
        { label: "date", ref: { spec: "asset-operation-test/1", at: new Date(0) } },
        { label: "deep", ref: deep },
        { label: "array-extra-property", ref: { spec: "asset-operation-test/1", items: arrayWithExtra } },
      ];

      for (const testCase of cases) {
        const parent = assetRef(`parent-${testCase.label}`);
        const result = await splitAsset({
          tenant: TENANT,
          parent: { assetRef: parent, quantity: "1", unit: "kg" },
          children: [{ assetRef: assetRef(`child-${testCase.label}`), quantity: "1", unit: "kg" }],
          operationEventRef: testCase.ref,
        }, s);
        expect(result, testCase.label).toMatchObject({
          ok: false,
          rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
        });
        expect(
          await s.findByRef({ tenant: TENANT, ...parent.externalReferences[0]! }),
          testCase.label,
        ).toBeNull();
      }
    });

    it("operationEventRef accepts a canonical serialized payload exactly at the 8192-byte cap", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "1", unit: "kg" },
        children: [{ assetRef: assetRef("child"), quantity: "1", unit: "kg" }],
        operationEventRef: {
          spec: "asset-operation-test/1",
          id: "boundary",
          payload: "x".repeat(8130),
        },
      }, s);
      expect(result).toMatchObject({ ok: true });
    });

    it("duplicate split by operationEventRef rejects and does not duplicate relationships", async () => {
      const s = getStore();
      const input = {
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "10", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "4", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "6", unit: "kg" },
        ],
        operationEventRef: opRef("duplicate"),
      };
      const first = await splitAsset(input, s);
      expect(first).toMatchObject({ ok: true });
      if (!first.ok) return;

      const duplicate = await splitAsset(input, s);
      expect(duplicate).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.OPERATION_DUPLICATE },
      });
      expect(await s.childrenOf(first.assets.parentIds[0]!)).toHaveLength(2);

      const concurrent = await Promise.all([
        splitAsset(input, s),
        splitAsset(input, s),
      ]);
      expect(concurrent.every((r) => !r.ok)).toBe(true);
      expect(await s.childrenOf(first.assets.parentIds[0]!)).toHaveLength(2);
    });

    it("cross-operation conservation: a second total split of the same parent with a new operationEventRef rejects", async () => {
      const s = getStore();
      const parent = assetRef("parent");
      const first = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: parent, quantity: "10", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "6", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "4", unit: "kg" },
        ],
        operationEventRef: opRef("cross-operation-first"),
      }, s);
      expect(first).toMatchObject({ ok: true });
      if (!first.ok) return;

      const second = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: parent, quantity: "10", unit: "kg" },
        children: [
          { assetRef: assetRef("left-second"), quantity: "7", unit: "kg" },
          { assetRef: assetRef("right-second"), quantity: "3", unit: "kg" },
        ],
        operationEventRef: opRef("cross-operation-second"),
      }, s);

      expect(second).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.PARENT_ALREADY_SPLIT },
      });
      expect(await s.childrenOf(first.assets.parentIds[0]!)).toHaveLength(2);
    });

    it("unit incompatibility rejects: kg + lb is not convertible in v1", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "2", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "1", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "1", unit: "lb" },
        ],
        operationEventRef: opRef("unit-mismatch"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.UNIT_MISMATCH },
      });
    });

    it("merge 25kg + 35kg → 60kg writes MERGED_FROM and can split back", async () => {
      const s = getStore();
      const left = assetRef("left");
      const right = assetRef("right");
      const merged = assetRef("merged");
      const mergeOp = opRef("merge-valid");

      const merge = await mergeAssets({
        tenant: TENANT,
        parents: [
          { assetRef: left, quantity: "25", unit: "kg" },
          { assetRef: right, quantity: "35", unit: "kg" },
        ],
        child: { assetRef: merged, quantity: "60", unit: "kg" },
        operationEventRef: mergeOp,
      }, s);

      expect(merge).toMatchObject({ ok: true, operation: "merge" });
      if (!merge.ok) return;
      expect(merge.relationships).toHaveLength(2);
      expect(merge.relationships.map((r) => r.relationType)).toEqual([
        "MERGED_FROM",
        "MERGED_FROM",
      ]);
      expect(merge.relationships.map((r) => r.quantity)).toEqual(["25", "35"]);
      for (const edge of merge.relationships) {
        expect(edge.operationEventRef).toEqual(mergeOp);
        expect(edge.childAssetId).toBe(merge.assets.childIds[0]);
      }

      const splitBack = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: merged, quantity: "60", unit: "kg" },
        children: [
          { assetRef: assetRef("split-left"), quantity: "25", unit: "kg" },
          { assetRef: assetRef("split-right"), quantity: "35", unit: "kg" },
        ],
        operationEventRef: opRef("split-back"),
      }, s);
      expect(splitBack).toMatchObject({ ok: true });
    });

    it("decimal representations are numeric: 60.000 = 25.0 + 35.00", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "60.000", unit: "kg" },
        children: [
          { assetRef: assetRef("left"), quantity: "25.0", unit: "kg" },
          { assetRef: assetRef("right"), quantity: "35.00", unit: "kg" },
        ],
        operationEventRef: opRef("decimal-canonical"),
      }, s);
      expect(result).toMatchObject({ ok: true });
      if (result.ok) {
        expect(result.relationships.map((r) => r.quantity)).toEqual(["25", "35"]);
      }
    });

    it("malformed quantity syntax rejects as ASSET_OPERATION_INPUT_INVALID", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "1e3", unit: "kg" },
        children: [{ assetRef: assetRef("child"), quantity: "1000", unit: "kg" }],
        operationEventRef: opRef("malformed-quantity"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
    });

    it("negative child quantity rejects: 60kg → 70kg + (-10kg) is not conservation", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "60", unit: "kg" },
        children: [
          { assetRef: assetRef("inflated"), quantity: "70", unit: "kg" },
          { assetRef: assetRef("negative"), quantity: "-10", unit: "kg" },
        ],
        operationEventRef: opRef("negative-child"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
      if (!result.ok) {
        expect(result.rejection.message).toMatch(/positive/i);
      }
    });

    it("negative parent quantity rejects even when the sum matches", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "-60", unit: "kg" },
        children: [{ assetRef: assetRef("child"), quantity: "-60", unit: "kg" }],
        operationEventRef: opRef("negative-parent"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
    });

    it("zero quantity edge rejects: lineage edges must carry positive mass", async () => {
      const s = getStore();
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: assetRef("parent"), quantity: "60", unit: "kg" },
        children: [
          { assetRef: assetRef("all"), quantity: "60", unit: "kg" },
          { assetRef: assetRef("zero"), quantity: "0", unit: "kg" },
        ],
        operationEventRef: opRef("zero-child"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
    });

    it("merge with a negative parent quantity rejects", async () => {
      const s = getStore();
      const result = await mergeAssets({
        tenant: TENANT,
        parents: [
          { assetRef: assetRef("p1"), quantity: "70", unit: "kg" },
          { assetRef: assetRef("p2"), quantity: "-10", unit: "kg" },
        ],
        child: { assetRef: assetRef("merged"), quantity: "60", unit: "kg" },
        operationEventRef: opRef("merge-negative"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
    });

    it("same reference with a different public identity rejects as ASSET_IDENTITY_MISMATCH", async () => {
      const s = getStore();
      const original = assetRef("parent");
      await s.registerAsset({
        tenant: TENANT,
        domain: original.domain,
        assetType: original.assetType,
        externalReferences: original.externalReferences,
      });
      const wrongIdentity: AssetRef = {
        ...original,
        assetType: "physical.container",
      };
      const result = await splitAsset({
        tenant: TENANT,
        parent: { assetRef: wrongIdentity, quantity: "1", unit: "kg" },
        children: [{ assetRef: assetRef("child"), quantity: "1", unit: "kg" }],
        operationEventRef: opRef("identity-mismatch"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.IDENTITY_MISMATCH },
      });
    });
  });
}

registerParitySuite("InMemoryAssetStore", () => new InMemoryAssetStore());

let database: Database | undefined;
afterAll(async () => {
  await database?.close();
});

describe.skipIf(!HAS_PG)("PostgreSQL AssetRepository", () => {
  registerParitySuite("Postgres implementation", () => {
    database ??= createDatabase({
      enabled: true,
      url: process.env.DATABASE_URL,
    });
    return database.assets;
  });
});
