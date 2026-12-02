/** SLICE-240-2: pure trust-ladder assessment semantics. */
import { describe, expect, it } from "vitest";

import {
  assessTrust,
  trustAssessmentBoundaryMillis,
} from "../../src/server/lib/process/measurement/trust";
import type { DeviceTrustRecord } from "../../src/config/device-trust";
import { measurementFixture, unsignedMeasurement } from "./measurement-test-utils";

const NOW = new Date("2026-12-02T14:30:01.120Z");
const OBSERVED_AT = "2026-12-02T14:30:00.000Z";

function trustRecord(overrides: Partial<DeviceTrustRecord> = {}): DeviceTrustRecord {
  return { ...measurementFixture("trust-policy").registryRecord, ...overrides };
}

describe("assessTrust", () => {
  it("returns DECLARED only when the device signature is not confirmed", () => {
    const record = trustRecord({
      secureElement: {
        attestationRef: "attestation://secure-element/1",
        validTo: "2027-01-01T00:00:00.000Z",
      },
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW, false)).toBe("DECLARED");
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW, true)).toBe("SECURE_DEVICE");
  });

  it("assigns SIGNED_DEVICE as the signed-registry floor", () => {
    expect(assessTrust({ observedAt: OBSERVED_AT }, trustRecord(), NOW)).toBe(
      "SIGNED_DEVICE",
    );
  });

  it("assigns SECURE_DEVICE only for a dated active secure-element attestation", () => {
    const active = trustRecord({
      secureElement: {
        attestationRef: "attestation://secure-element/1",
        validTo: "2026-12-02T14:30:01.120Z",
      },
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, active, NOW)).toBe("SECURE_DEVICE");

    const expired = trustRecord({
      secureElement: {
        attestationRef: "attestation://secure-element/1",
        validTo: "2026-12-02T14:30:01.119Z",
      },
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, expired, NOW)).toBe("SIGNED_DEVICE");
  });

  it("uses the conservative max(observedAt, receivedAt) validity boundary", () => {
    expect(trustAssessmentBoundaryMillis({ observedAt: OBSERVED_AT }, NOW)).toBe(
      NOW.getTime(),
    );
    const endsBetweenObservationAndReceipt = trustRecord({
      calibrations: [
        {
          certificateRef: "artifact://calibration/1",
          validTo: "2026-12-02T14:30:00.500Z",
        },
      ],
    });
    expect(
      assessTrust({ observedAt: OBSERVED_AT }, endsBetweenObservationAndReceipt, NOW),
    ).toBe("SIGNED_DEVICE");
  });

  it("assigns CALIBRATED_DEVICE over secure/signed when calibration is active", () => {
    const record = trustRecord({
      secureElement: {
        attestationRef: "attestation://secure-element/1",
        validTo: "2027-01-01T00:00:00.000Z",
      },
      calibrations: [
        {
          certificateRef: "artifact://calibration/1",
          validTo: "2026-12-03",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe(
      "CALIBRATED_DEVICE",
    );
  });

  it("expired calibration does not elevate, but lower active evidence still applies", () => {
    const record = trustRecord({
      secureElement: {
        attestationRef: "attestation://secure-element/1",
        validTo: "2027-01-01T00:00:00.000Z",
      },
      calibrations: [
        {
          certificateRef: "artifact://calibration/expired",
          validTo: "2026-12-02T14:29:59.999Z",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe("SECURE_DEVICE");
  });

  it("assigns INDEPENDENTLY_VERIFIED for active verification evidence", () => {
    const record = trustRecord({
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
          validTo: "2026-12-02T14:30:01.120Z",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe(
      "INDEPENDENTLY_VERIFIED",
    );
  });

  it("treats omitted verification validTo as non-expiring per D-240-Q7 shape", () => {
    const record = trustRecord({
      verifications: [
        {
          verifierRef: "actor://verifier/independent-lab",
          evidenceRef: "artifact://verification/permanent",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe(
      "INDEPENDENTLY_VERIFIED",
    );
  });


  it("valid dates alone are insufficient: empty evidence references cannot elevate", () => {
    const record = trustRecord({
      secureElement: {
        attestationRef: " ",
        validTo: "2027-01-01T00:00:00.000Z",
      },
      calibrations: [
        {
          certificateRef: " ",
          validTo: "2027-01-01T00:00:00.000Z",
        },
      ],
      verifications: [
        {
          verifierRef: " ",
          evidenceRef: "artifact://verification/empty-verifier",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe("SIGNED_DEVICE");
  });

  it("expired verification falls back to the highest lower active credential", () => {
    const record = trustRecord({
      calibrations: [
        {
          certificateRef: "artifact://calibration/1",
          validTo: "2027-01-01T00:00:00.000Z",
        },
      ],
      verifications: [
        {
          verifierRef: "actor://verifier/independent-lab",
          evidenceRef: "artifact://verification/expired",
          validTo: "2026-12-02T14:30:01.119Z",
        },
      ],
    });
    expect(assessTrust({ observedAt: OBSERVED_AT }, record, NOW)).toBe(
      "CALIBRATED_DEVICE",
    );
  });

  it("ignores sender-declared trustLevel completely and is deterministic", () => {
    const fixture = measurementFixture("trust-declared");
    const low = unsignedMeasurement(fixture, 1, { trustLevel: "DECLARED" });
    const high = unsignedMeasurement(fixture, 1, {
      trustLevel: "INDEPENDENTLY_VERIFIED",
    });
    const record = trustRecord();
    const first = assessTrust(low, record, NOW);
    expect(first).toBe("SIGNED_DEVICE");
    expect(assessTrust(high, record, NOW)).toBe(first);
    expect(assessTrust(high, record, NOW)).toBe(assessTrust(high, record, NOW));
  });
});
