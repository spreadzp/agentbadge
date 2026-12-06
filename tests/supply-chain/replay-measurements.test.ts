/**
 * SLICE-240-5: shipment replay measurement block — temperature custody
 * evidence resolves to public measurement rows with artifact digest,
 * observedAt, exact decimal value/unit, sequence, server-assessed trust and
 * honest verification status. Internal ingest/database ids stay private.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { ShipmentReplayResponseSchema } from "../../src/server/lib/econ-ledger/supply-chain/replay-types";
import { createEconLedgerShipmentsRoutes } from "../../src/server/routes/econ-ledger/econ-ledger-shipments-api";
import { shipmentAssetRef } from "../../src/server/lib/process/adapters/helpers";
import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import { toEconEvidenceRef } from "../../src/server/lib/process/measurement/evidence";
import {
  measurementFixture,
  signMeasurement,
  unsignedMeasurement,
} from "../process/measurement-test-utils";
import { makeChain, type MadeChain } from "./helpers/chain-fixture";

function appFor(chain: MadeChain): Hono {
  const app = new Hono();
  app.route("/", createEconLedgerShipmentsRoutes({ getDb: () => chain.db }));
  return app;
}

function memoryDb(): Database {
  // Same fixture convention as the other shipment replay tests: memory-backed
  // repositories, but a non-null db marker so the route does not report the
  // production "ledger disabled" state.
  return { ...createDatabase({ enabled: false }), db: {} as Database["db"] } as Database;
}

async function acceptedTemperatureMeasurement(db: Database, shipmentId: string) {
  const fixture = measurementFixture("replay-measurement");
  fixture.subjectAssetRef = shipmentAssetRef(shipmentId);
  await db.assets.registerAsset({
    domain: fixture.subjectAssetRef.domain,
    assetType: fixture.subjectAssetRef.assetType,
    externalReferences: fixture.subjectAssetRef.externalReferences.map((ref) => ({ ...ref })),
  });
  const signed = await signMeasurement(
    unsignedMeasurement(fixture, 1, {
      subjectAssetRef: fixture.subjectAssetRef,
      value: "-2.500",
      unit: "Cel",
    }),
    fixture.account,
  );
  const result = await ingestMeasurement(
    signed,
    { httpWallet: fixture.account.address },
    {
      artifacts: db.artifacts,
      measurementIngests: db.measurementIngests,
      assets: db.assets,
      registry: [fixture.registryRecord],
      // The fixture intentionally asserts the exact historical observedAt below;
      // pin the ingest receive clock so that artifact remains temporally valid
      // instead of aging out of the 60s test-device backward-skew window.
      now: () => new Date("2026-12-02T14:30:30.000Z"),
    },
  );
  if (!result.ok) throw new Error(`measurement ingest rejected: ${result.rejection.code}`);
  const artifactUri = `https://agentbadge.xyz/api/v1/artifacts/${result.artifactDigest}`;
  const econ = toEconEvidenceRef(
    signed,
    result.artifactDigest,
    artifactUri,
    fixture.registryRecord,
    { label: "DEVIN-TEST replay temperature sensor" },
  );
  if (!econ.supported) throw new Error("temperature evidence unexpectedly unsupported");
  return { fixture, signed, result, evidence: econ.evidence };
}

describe("GET /api/ledger/shipments/:id — measurement block (240-5)", () => {
  it("shows verified measurement rows for temperature custody evidence", async () => {
    const shipmentId = `devin-test-240-replay-${Date.now()}`;
    const db = memoryDb();
    const measurement = await acceptedTemperatureMeasurement(db, shipmentId);
    const chain = await makeChain({
      shipmentId,
      db,
      lifecycle: "verified",
      hops: [
        {
          receiver: `0x${"11".repeat(20)}` as `0x${string}`,
          amountUsdc: "10",
          evidenceRefs: [measurement.evidence],
        },
      ],
    });

    const res = await appFor(chain).request(`/api/ledger/shipments/${shipmentId}`);
    expect(res.status).toBe(200);
    const body = ShipmentReplayResponseSchema.parse(await res.json());
    expect(body.measurements).toHaveLength(1);
    const row = body.measurements![0]!;
    expect(row).toMatchObject({
      artifactDigest: measurement.result.artifactDigest,
      artifactUri: `/api/v1/artifacts/${measurement.result.artifactDigest}`,
      hopIndex: 0,
      property: "temperature",
      value: "-2.500",
      unit: "Cel",
      sequenceNumber: 1,
      declaredTrustLevel: "DECLARED",
      assessedTrustLevel: "SIGNED_DEVICE",
      verificationStatus: "verified-artifact-and-accepted-ingest",
      testDataMarker: "DEVIN-TEST",
    });
    expect(row.observedAt).toBe("2026-12-02T14:30:00.000Z");
    expect(row.subjectAssetRef?.externalReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ referenceType: "shipment", value: shipmentId }),
      ]),
    );

    // Public projection only: no ingest/database identifiers or canonical payload.
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("ingestId");
    expect(serialized).not.toContain("canonicalJson");
    expect(serialized).not.toContain("signature");
  });

  it("shows artifact-missing honestly instead of dropping a temperature evidence link", async () => {
    const shipmentId = `devin-test-240-replay-missing-${Date.now()}`;
    const hash = `0x${"42".repeat(32)}` as `0x${string}`;
    const chain = await makeChain({
      shipmentId,
      lifecycle: "verified",
      hops: [
        {
          receiver: `0x${"11".repeat(20)}` as `0x${string}`,
          amountUsdc: "10",
          evidenceRefs: [
            {
              type: "temperature",
              hash,
              issuer: { address: `0x${"11".repeat(20)}`, type: "device" },
            },
          ],
        },
      ],
    });

    const res = await appFor(chain).request(`/api/ledger/shipments/${shipmentId}`);
    expect(res.status).toBe(200);
    const body = ShipmentReplayResponseSchema.parse(await res.json());
    expect(body.measurements).toHaveLength(1);
    expect(body.measurements![0]).toMatchObject({
      artifactDigest: hash,
      artifactUri: `/api/v1/artifacts/${hash}`,
      verificationStatus: "artifact-missing",
    });
    expect(body.measurements![0]!.value).toBeUndefined();
    expect(body.measurements![0]!.assessedTrustLevel).toBeUndefined();
  });

  it("omits the measurements block when custody carries no temperature evidence", async () => {
    const chain = await makeChain({ lifecycle: "verified", hops: 1 });
    const res = await appFor(chain).request(`/api/ledger/shipments/${chain.shipmentId}`);
    expect(res.status).toBe(200);
    const body = ShipmentReplayResponseSchema.parse(await res.json());
    expect(body.measurements).toBeUndefined();
  });
});
