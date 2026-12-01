/**
 * SLICE-239-4: lineage constraint parity suite — cycle prevention,
 * fail-closed depth bound, uniqueness/duplicate negatives, and atomic races.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  InMemoryAssetStore,
  type AssetStore,
  type Database,
} from "@agentbadge/database";
import { ASSET_LINEAGE_DEPTH_LIMIT } from "../../src/server/lib/process/asset/limits";
import {
  ASSET_OPERATION_ERROR,
  splitAsset,
} from "../../src/server/lib/process/asset/operations";
import {
  buildLineageChain,
  LINEAGE_TENANT,
  lineageAssetRef,
  lineageOpRef,
  linkLineageAssets,
  registerLineageAsset,
} from "./asset-lineage-test-utils";

const HAS_PG = Boolean(process.env.DATABASE_URL);

function registerParitySuite(label: string, makeStore: () => AssetStore) {
  describe(label, () => {
    let store: AssetStore | undefined;
    const getStore = () => (store ??= makeStore());

    it("direct cycle A→B then B→A rejects and writes no inverse edge", async () => {
      const s = getStore();
      const a = await registerLineageAsset(s, "cycle-a");
      const b = await registerLineageAsset(s, "cycle-b");
      const first = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: a.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: b.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("cycle-first"),
      }, s);
      expect(first).toMatchObject({ ok: true });

      const inverse = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: b.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: a.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("cycle-inverse"),
      }, s);
      expect(inverse).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.CYCLE_DETECTED },
      });
      expect(await s.childrenOf(b.row.id)).toEqual([]);
    });

    it("transitive cycle A→B→C then C→A rejects", async () => {
      const s = getStore();
      const a = await registerLineageAsset(s, "trans-a");
      const b = await registerLineageAsset(s, "trans-b");
      const c = await registerLineageAsset(s, "trans-c");
      await linkLineageAssets(s, a.row, b.row, "trans-ab");
      await linkLineageAssets(s, b.row, c.row, "trans-bc");

      const result = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: c.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: a.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("trans-ca"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.CYCLE_DETECTED },
      });
      expect(await s.childrenOf(c.row.id)).toEqual([]);
    });

    it("cycle check fails closed when depth bound truncates reachability proof", async () => {
      const s = getStore();
      const chain = await buildLineageChain(s, "cycle-depth", ASSET_LINEAGE_DEPTH_LIMIT + 2);
      const parent = lineageAssetRef("cycle-depth-parent");
      const result = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: parent, quantity: "1", unit: "kg" },
        children: [{ assetRef: chain[0]!.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("cycle-depth-op"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.CYCLE_CHECK_TRUNCATED },
      });
      // Rejection is a non-write: even the lazily registered candidate parent rolls back.
      expect(await s.findByRef({
        tenant: LINEAGE_TENANT,
        namespace: "agentbadge:lineage-test",
        referenceType: "batch",
        value: "cycle-depth-parent",
      })).toBeNull();
    });

    it("self-relationship rejects as input-invalid before any edge write", async () => {
      const s = getStore();
      const a = await registerLineageAsset(s, "self-a");
      const result = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: a.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: a.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("self-op"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.INPUT_INVALID },
      });
      expect(await s.childrenOf(a.row.id)).toEqual([]);
    });

    it("external refs resolving to two assets reject instead of merging identities", async () => {
      const s = getStore();
      const left = await registerLineageAsset(s, "conflict-left");
      const right = await registerLineageAsset(s, "conflict-right");
      const badRef = {
        ...left.assetRef,
        externalReferences: [
          ...left.assetRef.externalReferences,
          ...right.assetRef.externalReferences,
        ],
      };
      const child = await registerLineageAsset(s, "conflict-child");
      const result = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: badRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: child.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("conflict-op"),
      }, s);
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: "ASSET_REF_CONFLICT" },
      });
    });

    it("concurrent inverse splits are serialized: exactly one wins and no cycle is committed", async () => {
      const s = getStore();
      const a = await registerLineageAsset(s, "race-a");
      const b = await registerLineageAsset(s, "race-b");
      const forward = {
        tenant: LINEAGE_TENANT,
        parent: { assetRef: a.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: b.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("race-forward"),
      };
      const inverse = {
        tenant: LINEAGE_TENANT,
        parent: { assetRef: b.assetRef, quantity: "1", unit: "kg" },
        children: [{ assetRef: a.assetRef, quantity: "1", unit: "kg" }],
        operationEventRef: lineageOpRef("race-inverse"),
      };

      const results = await Promise.all([
        splitAsset(forward, s),
        splitAsset(inverse, s),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const rejected = results.find((r) => !r.ok);
      expect(rejected).toMatchObject({
        rejection: { code: ASSET_OPERATION_ERROR.CYCLE_DETECTED },
      });
      const edgeCounts = await Promise.all([
        s.childrenOf(a.row.id),
        s.childrenOf(b.row.id),
      ]);
      expect(edgeCounts.flat()).toHaveLength(1);
    });

    it("concurrent duplicate split has exactly one success and no duplicate relationships", async () => {
      const s = getStore();
      const input = {
        tenant: LINEAGE_TENANT,
        parent: { assetRef: lineageAssetRef("dup-parent"), quantity: "2", unit: "kg" },
        children: [
          { assetRef: lineageAssetRef("dup-left"), quantity: "1", unit: "kg" },
          { assetRef: lineageAssetRef("dup-right"), quantity: "1", unit: "kg" },
        ],
        operationEventRef: lineageOpRef("dup-op"),
      };
      const results = await Promise.all([
        splitAsset(input, s),
        splitAsset(input, s),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const rejected = results.find((r) => !r.ok);
      expect(rejected).toMatchObject({
        rejection: { code: ASSET_OPERATION_ERROR.OPERATION_DUPLICATE },
      });
      const parentRow = await s.findByRef({
        tenant: LINEAGE_TENANT,
        ...input.parent.assetRef.externalReferences[0]!,
      });
      expect(await s.childrenOf(parentRow!.id)).toHaveLength(2);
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
