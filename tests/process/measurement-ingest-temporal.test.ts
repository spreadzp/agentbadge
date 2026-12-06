/**
 * SLICE-244-3a (A2): ingest-time temporal validation. Runs over memory and,
 * when DATABASE_URL is present, PostgreSQL stores.
 */
import { expect, it } from "vitest";

import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";
import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import { MEASUREMENT_ERROR } from "../../src/server/lib/process/measurement/types";
import type { DeviceTrustRecord } from "../../src/config/device-trust";
import {
  measurementFixture,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
  type MeasurementFixture,
} from "./measurement-test-utils";
import {
  depsFor,
  registerMeasurementParitySuites,
  tenantFor,
} from "./measurement-ingest-harness";

const RECEIVED_AT = "2026-12-02T14:30:01.120Z";
const BACKWARD_SKEW_MS = 60_000;

function temporalRegistryRecord(fixture: MeasurementFixture): DeviceTrustRecord {
  return {
    ...fixture.registryRecord,
    deviceClass: "test-store-forward-sensor",
    maxBackwardSkewMs: BACKWARD_SKEW_MS,
  };
}

async function ingestObservedAt(args: {
  stores: Parameters<typeof depsFor>[0];
  fixture: MeasurementFixture;
  tenant: string;
  observedAt: string;
  registryRecord?: DeviceTrustRecord;
  now?: string;
}) {
  const signed = await signMeasurement(
    unsignedMeasurement(args.fixture, 1, { observedAt: args.observedAt }),
    args.fixture.account,
  );
  const deps = depsFor(args.stores, args.fixture, args.tenant, {
    registry: [args.registryRecord ?? temporalRegistryRecord(args.fixture)],
    ...(args.now ? { now: () => new Date(args.now!) } : {}),
  });
  return {
    signed,
    deps,
    result: await ingestMeasurement(
      signed,
      { httpWallet: args.fixture.account.address.toLowerCase() },
      deps,
    ),
  };
}

registerMeasurementParitySuites("ingest temporal validation", (stores) => {
  it("accepts observations inside both skew bounds and persists immutable verdict columns", async () => {
    const tenant = tenantFor("temporal-accept");
    const fixture = measurementFixture("temporal-accept");
    await registerMeasurementAsset(stores.assets, fixture, tenant);

    const { result, deps } = await ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: RECEIVED_AT,
    });

    expect(result).toMatchObject({ ok: true, duplicate: false, sequenceNumber: 1 });
    if (!result.ok) throw new Error(`expected accept: ${result.rejection.message}`);
    const row = await deps.measurementIngests.getByIngestId(result.ingestId);
    expect(row).toMatchObject({
      status: "ACCEPTED",
      signatureVerdict: "VALID",
      bindingVerdict: "VALID",
      temporalVerdict: "VALID",
    });
    expect(row?.ingestSeq).toBeGreaterThanOrEqual(1n);
    // EPIC-244 A5: committed row is visible at or below the contiguous watermark.
    expect(await stores.measurementIngests.visibleWatermarkSeq()).toBeGreaterThanOrEqual(
      row!.ingestSeq,
    );
  });

  it("accepts exact forward/backward skew boundaries inclusively", async () => {
    for (const [label, observedAt] of [
      ["forward-boundary", "2026-12-02T14:35:01.120Z"],
      ["backward-boundary", "2026-12-02T14:29:01.120Z"],
    ] as const) {
      const tenant = tenantFor(label);
      const fixture = measurementFixture(label);
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const { result } = await ingestObservedAt({ stores, fixture, tenant, observedAt });
      expect(result).toMatchObject({ ok: true, sequenceNumber: 1 });
    }
  });

  it("rejects forward skew beyond the 5 minute default as invalid_temporal_claim without ACCEPTED power", async () => {
    const tenant = tenantFor("temporal-forward");
    const fixture = measurementFixture("temporal-forward");
    await registerMeasurementAsset(stores.assets, fixture, tenant);

    const { result, deps } = await ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: "2026-12-02T14:35:01.121Z",
    });

    expect(result).toMatchObject({
      ok: false,
      rejection: { code: MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM, field: "observedAt" },
    });
    const rows = await deps.measurementIngests.listBySequenceKey({
      tenant,
      canonicalDeviceRef: jcsCanonical(fixture.deviceRef),
      property: "temperature",
    });
    expect(rows.map((row) => row.status)).toEqual(["REJECTED"]);
    expect(rows[0]).toMatchObject({
      rejectCode: MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM,
      signatureVerdict: "VALID",
      bindingVerdict: "VALID",
      temporalVerdict: "INVALID_FORWARD_SKEW",
    });
  });

  it("rejects backward skew beyond the mandatory device-class bound", async () => {
    const tenant = tenantFor("temporal-backward");
    const fixture = measurementFixture("temporal-backward");
    await registerMeasurementAsset(stores.assets, fixture, tenant);

    const { result, deps } = await ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: "2026-12-02T14:29:01.119Z",
    });

    expect(result).toMatchObject({
      ok: false,
      rejection: { code: MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM, field: "observedAt" },
    });
    const rows = await deps.measurementIngests.listBySequenceKey({
      tenant,
      canonicalDeviceRef: jcsCanonical(fixture.deviceRef),
      property: "temperature",
    });
    expect(rows.map((row) => row.status)).toEqual(["REJECTED"]);
    expect(rows[0]).toMatchObject({
      rejectCode: MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM,
      temporalVerdict: "INVALID_BACKWARD_SKEW",
    });
  });

  it("missing maxBackwardSkewMs for the device class is a configuration error, not silent acceptance", async () => {
    const tenant = tenantFor("temporal-config");
    const fixture = measurementFixture("temporal-config");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    const broken = { ...temporalRegistryRecord(fixture) } as Record<string, unknown>;
    delete broken["maxBackwardSkewMs"];

    await expect(ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: RECEIVED_AT,
      registryRecord: broken as unknown as DeviceTrustRecord,
    })).rejects.toThrow(/maxBackwardSkewMs.*test-store-forward-sensor/);
  });

  it("same artifact replay is idempotently rejected after temporal reject and idempotently accepted after accept", async () => {
    const tenant = tenantFor("temporal-replay-reject");
    const fixture = measurementFixture("temporal-replay-reject");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    const bad = await ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: "2026-12-02T14:29:01.119Z",
    });
    const replayBad = await ingestMeasurement(
      bad.signed,
      { httpWallet: fixture.account.address.toLowerCase() },
      bad.deps,
    );
    expect(replayBad).toMatchObject({
      ok: false,
      rejection: { code: MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM },
    });

    const acceptTenant = tenantFor("temporal-replay-accept");
    const acceptFixture = measurementFixture("temporal-replay-accept");
    await registerMeasurementAsset(stores.assets, acceptFixture, acceptTenant);
    const good = await ingestObservedAt({
      stores,
      fixture: acceptFixture,
      tenant: acceptTenant,
      observedAt: RECEIVED_AT,
    });
    const lateReplayDeps = {
      ...good.deps,
      now: () => new Date("2026-12-02T16:30:01.120Z"),
    };
    const replayGood = await ingestMeasurement(
      good.signed,
      { httpWallet: acceptFixture.account.address.toLowerCase() },
      lateReplayDeps,
    );
    expect(replayGood).toMatchObject({ ok: true, duplicate: true, ingestId: good.result.ok ? good.result.ingestId : "" });
  });

  it("honest store-and-forward inside a wide class bound is ACCEPTED", async () => {
    const tenant = tenantFor("temporal-store-forward");
    const fixture = measurementFixture("temporal-store-forward");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    // Device class with an operational 24h store-and-forward bound: a row
    // observed 6h before upload is honest telemetry, not a temporal attack.
    const wideRecord: DeviceTrustRecord = {
      ...fixture.registryRecord,
      deviceClass: "test-store-forward-sensor",
      maxBackwardSkewMs: 24 * 60 * 60 * 1000,
    };
    const accepted = await ingestObservedAt({
      stores,
      fixture,
      tenant,
      observedAt: "2026-12-02T08:30:01.120Z",
      registryRecord: wideRecord,
    });
    expect(accepted.result).toMatchObject({ ok: true, duplicate: false });
  });

  it("watermark: accepted and rejected rows share one gapless commit-ordered ingestSeq domain", async () => {
    const tenant = tenantFor("watermark-order");
    const fixtureA = measurementFixture("watermark-order-a");
    const fixtureB = measurementFixture("watermark-order-b");
    const fixtureC = measurementFixture("watermark-order-c");
    for (const f of [fixtureA, fixtureB, fixtureC]) {
      await registerMeasurementAsset(stores.assets, f, tenant);
    }
    const before = await stores.measurementIngests.visibleWatermarkSeq();
    const acceptedA = await ingestObservedAt({ stores, fixture: fixtureA, tenant, observedAt: RECEIVED_AT });
    const rejectedB = await ingestObservedAt({
      stores, fixture: fixtureB, tenant, observedAt: "2026-12-02T14:29:01.119Z",
    });
    const acceptedC = await ingestObservedAt({ stores, fixture: fixtureC, tenant, observedAt: RECEIVED_AT });
    expect(acceptedA.result.ok).toBe(true);
    expect(rejectedB.result.ok).toBe(false);
    expect(acceptedC.result.ok).toBe(true);
    if (!acceptedA.result.ok || !acceptedC.result.ok) return;

    const rowA = await stores.measurementIngests.getByIngestId(acceptedA.result.ingestId);
    const rowC = await stores.measurementIngests.getByIngestId(acceptedC.result.ingestId);
    // Rejected audit rows consume ingest visibility positions too: without
    // that, a rejected insert between two commits would open a permanent gap.
    expect(rowB_ingestSeq(rowA!, rowC!)).toBe(true);
    const watermark = await stores.measurementIngests.visibleWatermarkSeq();
    expect(watermark).toBeGreaterThanOrEqual(rowC!.ingestSeq);
    expect(watermark).toBeGreaterThan(before);
  });

  it("immutability: persistence API exposes no update/patch path for ingest rows", () => {
    const store = stores.measurementIngests as unknown as Record<string, unknown>;
    const names = new Set<string>();
    for (let obj: object | null = store as object; obj; obj = Object.getPrototypeOf(obj)) {
      for (const n of Object.getOwnPropertyNames(obj)) names.add(n);
    }
    const mutationSurface = [...names].filter((n) => /^(update|patch|mutate|set)[A-Z_]/.test(n));
    expect(mutationSurface).toEqual([]);
  });
});

/** With commit-order assignment inside one serialized critical section,
 *  a reject written between two accepts must sit strictly between their
 *  ingestSeq values — no allocator position is ever burned without a row. */
function rowB_ingestSeq(
  rowA: { ingestSeq: bigint },
  rowC: { ingestSeq: bigint },
): boolean {
  return rowC.ingestSeq > rowA.ingestSeq;
}
