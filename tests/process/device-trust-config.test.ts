/** SLICE-240-2: device trust registry config validation guards. */
import { describe, expect, it } from "vitest";

import {
  assertDeviceRegistryValid,
  DEVICE_REGISTRY,
  trustValidToMillis,
  type DeviceTrustRecord,
} from "../../src/config/device-trust";
import { measurementFixture } from "./measurement-test-utils";

function record(overrides: Partial<DeviceTrustRecord> = {}): DeviceTrustRecord {
  return { ...measurementFixture("trust-config").registryRecord, ...overrides };
}

describe("device trust registry validation", () => {
  it("accepts the reviewed synthetic DEVIN-TEST registry and a fully populated valid record", () => {
    expect(() => assertDeviceRegistryValid()).not.toThrow();
    expect(DEVICE_REGISTRY).toHaveLength(1);
    expect(DEVICE_REGISTRY[0]?.deviceRef.externalReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          referenceType: "serial",
          value: "devin-test-240-synthetic-temp-01",
        }),
      ]),
    );
    expect(DEVICE_REGISTRY[0]?.secureElement).toBeUndefined();
    expect(DEVICE_REGISTRY[0]?.calibrations).toBeUndefined();
    expect(DEVICE_REGISTRY[0]?.verifications).toBeUndefined();
    expect(DEVICE_REGISTRY[0]?.note).toMatch(/DEVIN-TEST synthetic/);
    expect(() =>
      assertDeviceRegistryValid([
        record({
          secureElement: {
            attestationRef: "attestation://secure-element/1",
            validTo: "2027-01-01T00:00:00.000Z",
          },
          calibrations: [
            {
              certificateRef: "artifact://calibration/1",
              validTo: "2027-01-01",
            },
          ],
          verifications: [
            {
              verifierRef: "actor://verifier/independent-lab",
              evidenceRef: "artifact://verification/1",
            },
          ],
        }),
      ]),
    ).not.toThrow();
  });

  it("parses date-only validTo through end of UTC day and rejects invalid dates", () => {
    expect(trustValidToMillis("2027-01-01")).toBe(
      Date.parse("2027-01-01T23:59:59.999Z"),
    );
    expect(trustValidToMillis("2027-01-01T00:00:00.000Z")).toBe(
      Date.parse("2027-01-01T00:00:00.000Z"),
    );
    for (const bad of ["2027-01-32", "2027-02-31", "2027-02-31T00:00:00.000Z", "tomorrow", "2027-01-01T25:00:00Z", "2027-01-01T00:60:00Z", ""]) {
      expect(trustValidToMillis(bad)).toBeNull();
    }
    expect(() =>
      assertDeviceRegistryValid([
        record({
          calibrations: [
            { certificateRef: "artifact://calibration/bad", validTo: "tomorrow" },
          ],
        }),
      ]),
    ).toThrow(/validTo/);
  });

  it("rejects undated or malformed secure-element metadata", () => {
    expect(() =>
      assertDeviceRegistryValid([
        record({
          secureElement: {
            attestationRef: "",
            validTo: "2027-01-01T00:00:00.000Z",
          },
        }),
      ]),
    ).toThrow(/attestationRef/);
    expect(() =>
      assertDeviceRegistryValid([
        record({
          secureElement: true as unknown as DeviceTrustRecord["secureElement"],
        }),
      ]),
    ).toThrow(/secureElement/);
  });

  it("rejects secret-bearing fields and environment references recursively", () => {
    expect(() =>
      assertDeviceRegistryValid([
        record({
          calibrations: [
            {
              certificateRef: "artifact://calibration/1",
              validTo: "2027-01-01T00:00:00.000Z",
              body: { privateKey: "0xabc" },
            },
          ],
        }),
      ]),
    ).toThrow(/secret-bearing/);
    expect(() =>
      assertDeviceRegistryValid([
        record({ note: "copy value from process.env.DEVICE_KEY" }),
      ]),
    ).toThrow(/environment variables/);
  });
});
