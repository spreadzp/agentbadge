/**
 * SLICE-240-2 trust wiring parity — assessment is computed once at ingest,
 * persisted immutably, and never written back into the measurement artifact.
 * Runs over memory and, when DATABASE_URL is present, live PostgreSQL stores.
 */
import { expect, it } from "vitest";

import type { DeviceTrustRecord } from "../../src/config/device-trust";
import {
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
} from "../../src/server/lib/process/measurement/canonical";
import { ingestMeasurement } from "../../src/server/lib/process/measurement/ingest";
import type { TrustLevel } from "../../src/server/lib/process/measurement/types";
import {
  measurementFixture,
  registerMeasurementAsset,
  signMeasurement,
  unsignedMeasurement,
} from "./measurement-test-utils";
import {
  depsFor,
  registerMeasurementParitySuites,
  tenantFor,
} from "./measurement-ingest-harness";

registerMeasurementParitySuites("trust level persistence", (stores) => {
  it("persists each registry-evidenced level without mutating artifact canonical JSON", async () => {
    const cases: {
      label: string;
      metadata: Partial<DeviceTrustRecord>;
      expected: TrustLevel;
    }[] = [
      { label: "signed", metadata: {}, expected: "SIGNED_DEVICE" },
      {
        label: "secure",
        metadata: {
          secureElement: {
            attestationRef: "attestation://secure-element/1",
            validTo: "2027-01-01T00:00:00.000Z",
          },
        },
        expected: "SECURE_DEVICE",
      },
      {
        label: "calibrated",
        metadata: {
          secureElement: {
            attestationRef: "attestation://secure-element/1",
            validTo: "2027-01-01T00:00:00.000Z",
          },
          calibrations: [
            {
              certificateRef: "artifact://calibration/1",
              validTo: "2027-01-01T00:00:00.000Z",
            },
          ],
        },
        expected: "CALIBRATED_DEVICE",
      },
      {
        label: "verified",
        metadata: {
          calibrations: [
            {
              certificateRef: "artifact://calibration/1",
              validTo: "2027-01-01T00:00:00.000Z",
            },
          ],
          verifications: [
            {
              verifierRef: "actor://verifier/independent-lab",
              evidenceRef: "artifact://verification/1",
              validTo: "2027-01-01T00:00:00.000Z",
            },
          ],
        },
        expected: "INDEPENDENTLY_VERIFIED",
      },
    ];

    for (const testCase of cases) {
      const tenant = tenantFor(`trust-${testCase.label}`);
      const fixture = measurementFixture(`trust-${testCase.label}`);
      await registerMeasurementAsset(stores.assets, fixture, tenant);
      const registryRecord = { ...fixture.registryRecord, ...testCase.metadata };
      const deps = {
        ...depsFor(stores, fixture, tenant),
        registry: [registryRecord],
      };
      const signed = await signMeasurement(
        unsignedMeasurement(fixture, 1),
        fixture.account,
      );
      const canonicalBefore = measurementArtifactCanonicalJson(signed);
      const digestBefore = measurementArtifactHash(signed);

      const result = await ingestMeasurement(
        signed,
        { httpWallet: fixture.account.address.toLowerCase() },
        deps,
      );

      expect(result).toMatchObject({
        ok: true,
        assessedTrustLevel: testCase.expected,
        declaredTrustLevel: "DECLARED",
      });
      if (!result.ok) throw new Error(result.rejection.message);
      expect(result.artifactDigest).toBe(digestBefore);
      const artifact = await stores.artifacts.getArtifact(digestBefore);
      expect(artifact?.canonicalJson).toBe(canonicalBefore);
      expect(artifact?.canonicalJson).not.toContain("assessedTrustLevel");
      const row = await stores.measurementIngests.findAcceptedByArtifactDigest(digestBefore);
      expect(row?.assessedTrustLevel).toBe(testCase.expected);
      expect(row?.declaredTrustLevel).toBe("DECLARED");
    }
  });

  it("expired calibration does not elevate an accepted ingest", async () => {
    const tenant = tenantFor("trust-expired-calibration");
    const fixture = measurementFixture("trust-expired-calibration");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    const deps = {
      ...depsFor(stores, fixture, tenant),
      registry: [
        {
          ...fixture.registryRecord,
          calibrations: [
            {
              certificateRef: "artifact://calibration/expired",
              validTo: "2026-12-02T14:30:01.119Z",
            },
          ],
        },
      ],
    };
    const signed = await signMeasurement(
      unsignedMeasurement(fixture, 1),
      fixture.account,
    );
    const result = await ingestMeasurement(
      signed,
      { httpWallet: fixture.account.address.toLowerCase() },
      deps,
    );
    expect(result).toMatchObject({
      ok: true,
      assessedTrustLevel: "SIGNED_DEVICE",
    });
  });

  it("registry edits affect only future observations; replay keeps the immutable stored level", async () => {
    const tenant = tenantFor("trust-immutable");
    const fixture = measurementFixture("trust-immutable");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    const plainDeps = depsFor(stores, fixture, tenant);
    const firstSigned = await signMeasurement(
      unsignedMeasurement(fixture, 1),
      fixture.account,
    );
    const first = await ingestMeasurement(
      firstSigned,
      { httpWallet: fixture.account.address.toLowerCase() },
      plainDeps,
    );
    if (!first.ok) throw new Error(first.rejection.message);
    expect(first.assessedTrustLevel).toBe("SIGNED_DEVICE");

    const verifiedRecord: DeviceTrustRecord = {
      ...fixture.registryRecord,
      verifications: [
        {
          verifierRef: "actor://verifier/independent-lab",
          evidenceRef: "artifact://verification/upgraded-after-first",
          validTo: "2027-01-01T00:00:00.000Z",
        },
      ],
    };
    const upgradedDeps = { ...plainDeps, registry: [verifiedRecord] };
    const replay = await ingestMeasurement(
      firstSigned,
      { httpWallet: fixture.account.address.toLowerCase() },
      upgradedDeps,
    );
    expect(replay).toMatchObject({
      ok: true,
      duplicate: true,
      assessedTrustLevel: "SIGNED_DEVICE",
    });

    const secondSigned = await signMeasurement(
      unsignedMeasurement(fixture, 2, { previousRecordHash: first.artifactDigest }),
      fixture.account,
    );
    const second = await ingestMeasurement(
      secondSigned,
      { httpWallet: fixture.account.address.toLowerCase() },
      upgradedDeps,
    );
    expect(second).toMatchObject({
      ok: true,
      duplicate: false,
      assessedTrustLevel: "INDEPENDENTLY_VERIFIED",
    });
  });

  it("sender-declared INDEPENDENTLY_VERIFIED remains audit-only and cannot self-upgrade", async () => {
    const tenant = tenantFor("trust-self-upgrade");
    const fixture = measurementFixture("trust-self-upgrade");
    await registerMeasurementAsset(stores.assets, fixture, tenant);
    const signed = await signMeasurement(
      unsignedMeasurement(fixture, 1, { trustLevel: "INDEPENDENTLY_VERIFIED" }),
      fixture.account,
    );
    const result = await ingestMeasurement(
      signed,
      { httpWallet: fixture.account.address.toLowerCase() },
      depsFor(stores, fixture, tenant),
    );
    expect(result).toMatchObject({
      ok: true,
      declaredTrustLevel: "INDEPENDENTLY_VERIFIED",
      assessedTrustLevel: "SIGNED_DEVICE",
    });
  });
});
