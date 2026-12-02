/**
 * SLICE-240-1 service parity — chain, dedupe and conflict validation. Runs over memory and, when
 * DATABASE_URL is present, live PostgreSQL stores.
 */
import { expect, it } from "vitest";

import {
  jcsCanonical,
  measurementArtifactHash,
} from "../../src/server/lib/process/measurement/canonical";
import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import { MEASUREMENT_ERROR } from "../../src/server/lib/process/measurement/types";
import {
  measurementFixture,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
  ZERO_HASH,
} from "./measurement-test-utils";
import {
  acceptFirst,
  depsFor,
  registerMeasurementParitySuites,
  tenantFor,
} from "./measurement-ingest-harness";

registerMeasurementParitySuites("chain, dedupe and conflict validation", (stores) => {
    it("sequence gap and prevHash mismatch are distinct; rejected rows audit but do not block resubmit", async () => {
      const tenant = tenantFor("chain");
      const fixture = measurementFixture("chain");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const first = await acceptFirst(stores, fixture, tenant, deps);

      const gapSigned = await signMeasurement(
        unsignedMeasurement(fixture, 3, { previousRecordHash: first.result.artifactDigest }),
        fixture.account,
      );
      const gap = await ingestMeasurement(
        gapSigned,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(gap).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.SEQUENCE_GAP, expectedSequence: 2 },
      });

      const badChainSigned = await signMeasurement(
        unsignedMeasurement(fixture, 2, { previousRecordHash: ZERO_HASH }),
        fixture.account,
      );
      const badChain = await ingestMeasurement(
        badChainSigned,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(badChain).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.PREVHASH_MISMATCH },
      });

      const corrected = await signMeasurement(
        unsignedMeasurement(fixture, 2, { previousRecordHash: first.result.artifactDigest }),
        fixture.account,
      );
      const accepted = await ingestMeasurement(
        corrected,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(accepted).toMatchObject({ ok: true, sequenceNumber: 2 });

      const rows = await stores.measurementIngests.listBySequenceKey({
        tenant,
        canonicalDeviceRef: jcsCanonical(fixture.registryRecord.deviceRef),
        property: "temperature",
      });
      expect(rows.filter((r) => r.status === "ACCEPTED")).toHaveLength(2);
      expect(rows.filter((r) => r.status === "REJECTED").map((r) => r.rejectCode)).toEqual(
        expect.arrayContaining([
          MEASUREMENT_ERROR.SEQUENCE_GAP,
          MEASUREMENT_ERROR.PREVHASH_MISMATCH,
        ]),
      );
    });

    it("first sequence must be exactly 1 and must not carry previousRecordHash", async () => {
      const tenant = tenantFor("first");
      const fixture = measurementFixture("first");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const zero = await signMeasurement(unsignedMeasurement(fixture, 0), fixture.account);
      expect(
        await ingestMeasurement(zero, { httpWallet: fixture.account.address }, deps),
      ).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.SEQUENCE_GAP, expectedSequence: 1 },
      });

      const withPrev = await signMeasurement(
        unsignedMeasurement(fixture, 1, { previousRecordHash: ZERO_HASH }),
        fixture.account,
      );
      expect(
        await ingestMeasurement(withPrev, { httpWallet: fixture.account.address }, deps),
      ).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.PREVHASH_MISMATCH },
      });
    });

    it("duplicate accepted artifact is idempotent and writes no second ingest row", async () => {
      const tenant = tenantFor("dedupe");
      const fixture = measurementFixture("dedupe");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const first = await acceptFirst(stores, fixture, tenant, deps);
      const replay = await ingestMeasurement(
        first.signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(replay).toMatchObject({
        ok: true,
        duplicate: true,
        ingestId: first.result.ingestId,
        artifactDigest: first.result.artifactDigest,
      });
      const rows = await stores.measurementIngests.listBySequenceKey({
        tenant,
        canonicalDeviceRef: jcsCanonical(fixture.registryRecord.deviceRef),
        property: "temperature",
      });
      expect(rows).toHaveLength(1);
    });

    it("EVM address case variation still binds to the registered device key", async () => {
      const tenant = tenantFor("address-case");
      const fixture = measurementFixture("address-case");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const lowerCaseRef = {
        ...fixture.deviceRef,
        externalReferences: fixture.deviceRef.externalReferences.map((ref) =>
          ref.referenceType === "address"
            ? { ...ref, value: ref.value.toLowerCase() }
            : ref,
        ),
      };
      const signed = await signMeasurement(
        unsignedMeasurement(fixture, 1, { deviceRef: lowerCaseRef }),
        fixture.account,
      );
      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(result).toMatchObject({ ok: true, sequenceNumber: 1 });
    });

    it("device external-reference array order does not split the canonical sequence stream", async () => {
      const tenant = tenantFor("ref-order");
      const fixture = measurementFixture("ref-order");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const first = await acceptFirst(stores, fixture, tenant, deps);
      const reversedRef = {
        ...fixture.deviceRef,
        externalReferences: [...fixture.deviceRef.externalReferences].reverse(),
      };
      const second = await signMeasurement(
        unsignedMeasurement(fixture, 2, {
          deviceRef: reversedRef,
          previousRecordHash: first.result.artifactDigest,
        }),
        fixture.account,
      );
      const result = await ingestMeasurement(
        second,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(result).toMatchObject({ ok: true, sequenceNumber: 2 });
    });

    it("asset reference resolving to different domain/assetType is unknown, not silently accepted", async () => {
      const tenant = tenantFor("asset-identity");
      const fixture = measurementFixture("asset-identity");
      await stores.assets.registerAsset({
        tenant,
        domain: "supply-chain",
        assetType: "physical.container",
        externalReferences: fixture.subjectAssetRef.externalReferences,
      });
      const signed = await signMeasurement(
        unsignedMeasurement(fixture, 1),
        fixture.account,
      );
      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        depsFor(stores, fixture, tenant),
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.UNKNOWN_ASSET_REF },
      });
    });

    it("pre-existing immutable artifact content conflict maps to MEASUREMENT_ARTIFACT_CONFLICT", async () => {
      const tenant = tenantFor("artifact-store-conflict");
      const fixture = measurementFixture("artifact-store-conflict");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const signed = await signMeasurement(
        unsignedMeasurement(fixture, 1),
        fixture.account,
      );
      const digest = measurementArtifactHash(signed);
      await stores.artifacts.putArtifact({
        digest,
        kind: "measurement-observation/1",
        canonicalJson: '{"conflicting":true}',
      });
      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.ARTIFACT_CONFLICT },
      });
    });});
