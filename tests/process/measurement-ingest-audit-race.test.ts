/**
 * SLICE-240-1 service parity — audit, hostile-input and race validation. Runs over memory and, when
 * DATABASE_URL is present, live PostgreSQL stores.
 */
import { describe, expect, it } from "vitest";
import type { MeasurementIngestStore } from "@agentbadge/database";

import { assertDeviceRegistryValid, type DeviceTrustRecord } from "../../src/config/device-trust";
import { jcsCanonical } from "../../src/server/lib/process/measurement/canonical";
import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import { MEASUREMENT_ERROR } from "../../src/server/lib/process/measurement/types";
import {
  measurementFixture,
  measurementOther,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
} from "./measurement-test-utils";
import {
  acceptFirst,
  depsFor,
  failingFirstInsert,
  registerMeasurementParitySuites,
  tenantFor,
} from "./measurement-ingest-harness";

registerMeasurementParitySuites("audit, hostile-input and race validation", (stores) => {
    it("forged signer audit is unattributed to victim stream and stores only bounded fingerprint", async () => {
      const tenant = tenantFor("audit-blast");
      const fixture = measurementFixture("audit-blast");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const inserts: Parameters<MeasurementIngestStore["insertMeasurementIngest"]>[0][] = [];
      const capture: MeasurementIngestStore = {
        insertMeasurementIngest: async (input, options) => {
          inserts.push(input);
          return stores.measurementIngests.insertMeasurementIngest(input, options);
        },
        getByIngestId: (id) => stores.measurementIngests.getByIngestId(id),
        findAcceptedByArtifactDigest: (digest) =>
          stores.measurementIngests.findAcceptedByArtifactDigest(digest),
        getLatestAcceptedSequence: (key) =>
          stores.measurementIngests.getLatestAcceptedSequence(key),
        listBySequenceKey: (key) => stores.measurementIngests.listBySequenceKey(key),
        visibleWatermarkSeq: () => stores.measurementIngests.visibleWatermarkSeq(),
        listRowsUpToWatermark: async () => [],
      };
      const deps = depsFor(stores, fixture, tenant, { measurementIngests: capture });
      const forged = await signMeasurement(
        unsignedMeasurement(fixture, 1),
        measurementOther,
      );
      const result = await ingestMeasurement(
        forged,
        {
          httpWallet: fixture.account.address.toLowerCase(),
          rawBodySha256: "a".repeat(64),
          rawBodyBytes: 1234,
        },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.DEVICE_SIGNER_MISMATCH },
      });
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).toMatchObject({
        status: "REJECTED",
        canonicalDeviceRef: null,
        payload: {
          inputOmitted: true,
          inputSha256: "a".repeat(64),
          inputBytes: 1234,
          httpWallet: fixture.account.address.toLowerCase(),
        },
      });
      expect(JSON.stringify(inserts[0]?.payload)).not.toContain("subjectAssetRef");
      const victimRows = await stores.measurementIngests.listBySequenceKey({
        tenant,
        canonicalDeviceRef: jcsCanonical(fixture.registryRecord.deviceRef),
        property: "temperature",
      });
      expect(victimRows).toHaveLength(0);
    });

    it("attacker-controlled unicode/NUL/deep nesting/year-0000 inputs reject stably without 500", async () => {
      const tenant = tenantFor("hostile-input");
      const fixture = measurementFixture("hostile-input");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
      let deep: unknown = [];
      for (let i = 0; i < 5000; i += 1) deep = [deep];
      const nulKey = `a\u0000`;
      const loneKey = `a\uD800`;
      for (const bad of [
        { ...signed, unit: "\uD800" },
        { ...signed, unit: "C\u0000" },
        { ...signed, [nulKey]: 1 },
        { ...signed, [loneKey]: 1 },
        { ...signed, extra: deep },
        { ...signed, observedAt: "0000-01-01T00:00:00Z" },
      ]) {
        const result = await ingestMeasurement(
          bad,
          { httpWallet: fixture.account.address.toLowerCase() },
          deps,
        );
        expect(result).toMatchObject({
          ok: false,
          rejection: { code: MEASUREMENT_ERROR.SCHEMA_INVALID },
        });
        if (!result.ok) {
          expect(result.rejection.message).not.toContain("\u0000");
          expect(result.rejection.message).not.toContain("\uD800");
          expect(result.rejection.message.length).toBeLessThanOrEqual(1000);
        }
      }
    });

    it("audit write failure still returns the deterministic rejection", async () => {
      const tenant = tenantFor("audit-failure");
      const fixture = measurementFixture("audit-failure");
      const throwing: MeasurementIngestStore = {
        insertMeasurementIngest: async () => {
          throw new Error("audit store unavailable");
        },
        getByIngestId: (id) => stores.measurementIngests.getByIngestId(id),
        findAcceptedByArtifactDigest: (digest) =>
          stores.measurementIngests.findAcceptedByArtifactDigest(digest),
        getLatestAcceptedSequence: (key) =>
          stores.measurementIngests.getLatestAcceptedSequence(key),
        listBySequenceKey: (key) => stores.measurementIngests.listBySequenceKey(key),
        visibleWatermarkSeq: () => stores.measurementIngests.visibleWatermarkSeq(),
        listRowsUpToWatermark: async () => [],
      };
      const result = await ingestMeasurement(
        { bad: true },
        { httpWallet: fixture.account.address.toLowerCase() },
        depsFor(stores, fixture, tenant, { measurementIngests: throwing }),
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.SCHEMA_INVALID },
      });
    });

    it("concurrent retry accepted before sequence validation is duplicate, not a false gap", async () => {
      const tenant = tenantFor("race-dedupe");
      const fixture = measurementFixture("race-dedupe");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const first = await acceptFirst(stores, fixture, tenant, depsFor(stores, fixture, tenant));
      let hideFirstDedupeHit = true;
      const racing: MeasurementIngestStore = {
        insertMeasurementIngest: (input, options) =>
          stores.measurementIngests.insertMeasurementIngest(input, options),
        getByIngestId: (id) => stores.measurementIngests.getByIngestId(id),
        findAcceptedByArtifactDigest: async (digest) => {
          if (hideFirstDedupeHit) {
            hideFirstDedupeHit = false;
            return null;
          }
          return stores.measurementIngests.findAcceptedByArtifactDigest(digest);
        },
        getLatestAcceptedSequence: (key) =>
          stores.measurementIngests.getLatestAcceptedSequence(key),
        listBySequenceKey: (key) => stores.measurementIngests.listBySequenceKey(key),
        visibleWatermarkSeq: () => stores.measurementIngests.visibleWatermarkSeq(),
        listRowsUpToWatermark: async () => [],
      };
      const result = await ingestMeasurement(
        first.signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        depsFor(stores, fixture, tenant, { measurementIngests: racing }),
      );
      expect(result).toMatchObject({
        ok: true,
        duplicate: true,
        ingestId: first.result.ingestId,
      });
    });

    it.each([
      ["MEASUREMENT_ARTIFACT_CONFLICT", MEASUREMENT_ERROR.ARTIFACT_CONFLICT],
      ["MEASUREMENT_SEQUENCE_CONFLICT", MEASUREMENT_ERROR.SEQUENCE_GAP],
      ["MEASUREMENT_INGEST_CONFLICT", MEASUREMENT_ERROR.INGEST_CONFLICT],
    ] as const)("store conflict %s maps to stable domain rejection %s", async (storeCode, expectedCode) => {
      const tenant = tenantFor(`conflict-${storeCode}`);
      const fixture = measurementFixture(`conflict-${storeCode}`);
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const wrapped = failingFirstInsert(stores.measurementIngests, storeCode);
      const deps = depsFor(stores, fixture, tenant, { measurementIngests: wrapped });
      const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: expectedCode },
      });
    });});

describe("device registry guards", () => {
  const base = measurementFixture("registry-guard").registryRecord;
  it("rejects duplicate signing addresses and refs without exactly one eip155 address", () => {
    expect(() => assertDeviceRegistryValid([base, base])).toThrow(/duplicate signing address/);
    const noAddress: DeviceTrustRecord = {
      deviceClass: "registry-guard-class",
      maxBackwardSkewMs: 60_000,
      deviceRef: {
        type: "DEVICE",
        externalReferences: [
          {
            namespace: "agentbadge:measurement-test",
            referenceType: "serial",
            value: "sensor-no-address",
          },
        ],
      },
    };
    expect(() => assertDeviceRegistryValid([noAddress])).toThrow(/exactly one eip155/);
  });

  it("EVM address hex case is representation-only in registry identity keys", () => {
    const lower: DeviceTrustRecord = {
      ...base,
      deviceRef: {
        ...base.deviceRef,
        externalReferences: base.deviceRef.externalReferences.map((ref) =>
          ref.referenceType === "address"
            ? { ...ref, value: ref.value.toLowerCase() }
            : ref,
        ),
      },
    };
    const upper: DeviceTrustRecord = {
      ...base,
      deviceRef: {
        ...base.deviceRef,
        externalReferences: base.deviceRef.externalReferences.map((ref) =>
          ref.referenceType === "address"
            ? { ...ref, value: `0x${ref.value.slice(2).toUpperCase()}` }
            : ref,
        ),
      },
    };
    expect(() => assertDeviceRegistryValid([lower, upper])).toThrow(
      /duplicate signing address|duplicate deviceRef/,
    );
  });
});
