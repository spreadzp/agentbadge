/**
 * SLICE-240-1 service parity — acceptance and signer validation. Runs over memory and, when
 * DATABASE_URL is present, live PostgreSQL stores.
 */
import { expect, it } from "vitest";

import {
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
} from "../../src/server/lib/process/measurement/canonical";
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
  depsFor,
  registerMeasurementParitySuites,
  tenantFor,
} from "./measurement-ingest-harness";

registerMeasurementParitySuites("acceptance and signer validation", (stores) => {
    it("accepts a valid signed observation and stores exact canonical artifact", async () => {
      const tenant = tenantFor("accept");
      const fixture = measurementFixture("accept");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const signed = await signMeasurement(
        unsignedMeasurement(fixture, 1, { trustLevel: "INDEPENDENTLY_VERIFIED" }),
        fixture.account,
      );

      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );

      expect(result).toMatchObject({
        ok: true,
        duplicate: false,
        sequenceNumber: 1,
        declaredTrustLevel: "INDEPENDENTLY_VERIFIED",
        assessedTrustLevel: "SIGNED_DEVICE",
        receivedAt: "2026-12-02T14:30:01.120Z",
      });
      if (!result.ok) return;
      expect(result.artifactDigest).toBe(measurementArtifactHash(signed));
      const artifact = await stores.artifacts.getArtifact(result.artifactDigest);
      expect(artifact?.canonicalJson).toBe(measurementArtifactCanonicalJson(signed));
      expect(artifact?.canonicalJson).not.toContain("receivedAt");
    });

    it("accepts a strict 1..5 ordered chain with previousRecordHash links", async () => {
      const tenant = tenantFor("series");
      const fixture = measurementFixture("series");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      let previous: string | undefined;
      for (let sequenceNumber = 1; sequenceNumber <= 5; sequenceNumber += 1) {
        const unsigned = unsignedMeasurement(fixture, sequenceNumber, {
          ...(previous ? { previousRecordHash: previous } : {}),
        });
        const signed = await signMeasurement(unsigned, fixture.account);
        const result = await ingestMeasurement(
          signed,
          { httpWallet: fixture.account.address.toLowerCase() },
          deps,
        );
        expect(result).toMatchObject({ ok: true, sequenceNumber });
        if (!result.ok) throw new Error(result.rejection.message);
        previous = result.artifactDigest;
      }
    });

    it("numeric value and receivedAt reject as schema-invalid before signature work", async () => {
      const tenant = tenantFor("schema");
      const fixture = measurementFixture("schema");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);

      for (const bad of [
        { ...signed, value: -2.5 },
        { ...signed, receivedAt: "2026-12-02T14:30:01.000Z" },
        { ...signed, sequenceNumber: Number.MAX_SAFE_INTEGER + 1 },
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
      }
    });

    it("unregistered device, wrong observation signer and wrong HTTP signer use distinct stable codes", async () => {
      const tenant = tenantFor("signers");
      const fixture = measurementFixture("signers");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const unsigned = unsignedMeasurement(fixture, 1);
      const signedByOther = await signMeasurement(unsigned, measurementOther);

      const unregistered = await ingestMeasurement(
        signedByOther,
        { httpWallet: measurementOther.address.toLowerCase() },
        { ...depsFor(stores, fixture, tenant), registry: [] },
      );
      expect(unregistered).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.DEVICE_NOT_REGISTERED },
      });

      const wrongObservationSigner = await ingestMeasurement(
        signedByOther,
        { httpWallet: fixture.account.address.toLowerCase() },
        depsFor(stores, fixture, tenant),
      );
      expect(wrongObservationSigner).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.DEVICE_SIGNER_MISMATCH },
      });

      const signed = await signMeasurement(unsigned, fixture.account);
      const wrongHttpSigner = await ingestMeasurement(
        signed,
        { httpWallet: measurementOther.address.toLowerCase() },
        depsFor(stores, fixture, tenant),
      );
      expect(wrongHttpSigner).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.DEVICE_SIGNER_MISMATCH },
      });
    });

    it("malformed/non-eip191 signature rejects as MEASUREMENT_SIGNATURE_INVALID", async () => {
      const tenant = tenantFor("bad-sig");
      const fixture = measurementFixture("bad-sig");
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const deps = depsFor(stores, fixture, tenant);
      const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
      for (const bad of [
        { ...signed, signature: { scheme: "eip191", value: "0x12" } },
        { ...signed, signature: { scheme: "eddsa", value: signed.signature.value } },
      ]) {
        const result = await ingestMeasurement(
          bad,
          { httpWallet: fixture.account.address.toLowerCase() },
          deps,
        );
        expect(result).toMatchObject({
          ok: false,
          rejection: { code: MEASUREMENT_ERROR.SIGNATURE_INVALID },
        });
      }
    });

    it("unknown subject asset rejects with UNKNOWN_ASSET_REF", async () => {
      const tenant = tenantFor("unknown-asset");
      const fixture = measurementFixture("unknown-asset");
      const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        depsFor(stores, fixture, tenant),
      );
      expect(result).toMatchObject({
        ok: false,
        rejection: { code: MEASUREMENT_ERROR.UNKNOWN_ASSET_REF, field: "subjectAssetRef" },
      });
    });});
