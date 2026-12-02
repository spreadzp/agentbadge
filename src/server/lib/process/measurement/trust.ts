/**
 * SLICE-240-2 (D-235-22/39, D-240-Q6/Q7): assess-once-at-ingest trust ladder.
 *
 * The sender-declared `trustLevel` is audit data only and is deliberately not
 * an input here. Assessment uses registry credentials that are active at a
 * conservative boundary: max(observedAt, receivedAt/ingest time). Using the
 * later boundary prevents a device from self-backdating observedAt into an
 * expired credential validity window. Registry credentials are config
 * assertions in v1; this function does not fetch or verify external evidence.
 */
import {
  trustValidToMillis,
  type DeviceTrustRecord,
} from "../../../../config/device-trust";
import type { MeasurementObservationInput, TrustLevel } from "./types";

const activeAt = (validTo: string, boundaryMillis: number): boolean => {
  const validToMillis = trustValidToMillis(validTo);
  return validToMillis !== null && validToMillis >= boundaryMillis;
};

const hasEvidenceReference = (value: string | undefined): boolean =>
  typeof value === "string" && value.trim().length > 0;

export function trustAssessmentBoundaryMillis(
  observation: Pick<MeasurementObservationInput, "observedAt">,
  now: Date,
): number {
  return Math.max(Date.parse(observation.observedAt), now.getTime());
}

/**
 * Return the highest applicable ladder level. Higher credentials do not need
 * to form a cumulative chain in v1: independent verification outranks local
 * calibration/secure-element assertions because it is external evidence.
 */
export function assessTrust(
  observation: Pick<MeasurementObservationInput, "observedAt">,
  registryEntry: DeviceTrustRecord,
  now: Date,
  signatureValid = true,
): TrustLevel {
  if (!signatureValid) return "DECLARED";
  const boundary = trustAssessmentBoundaryMillis(observation, now);

  const verified = registryEntry.verifications?.some(
    (verification) =>
      hasEvidenceReference(verification.verifierRef) &&
      hasEvidenceReference(verification.evidenceRef) &&
      (verification.validTo === undefined || activeAt(verification.validTo, boundary)),
  );
  if (verified) return "INDEPENDENTLY_VERIFIED";

  const calibrated = registryEntry.calibrations?.some(
    (calibration) =>
      hasEvidenceReference(calibration.certificateRef) &&
      activeAt(calibration.validTo, boundary),
  );
  if (calibrated) return "CALIBRATED_DEVICE";

  if (
    registryEntry.secureElement &&
    hasEvidenceReference(registryEntry.secureElement.attestationRef) &&
    activeAt(registryEntry.secureElement.validTo, boundary)
  ) {
    return "SECURE_DEVICE";
  }
  return "SIGNED_DEVICE";
}
