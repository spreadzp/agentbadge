/**
 * SLICE-240-3: MeasurementObservation → EvidenceRef adapters (D-240-Q16).
 *
 * Two representations are deliberately explicit:
 *   - canonical process-contracts EvidenceRef: issuer is the device ActorRef;
 *   - econ-events write evidence: issuer is the legacy participant-role shape
 *     {address,type:"device",label?} required by the closed write schema.
 * They are not interchangeable. The canonical form preserves process identity;
 * the econ form exists only to enter the existing ledger write payload.
 *
 * Observation bytes stay in the artifact store. Only digest/type/issuer/URI
 * references enter evidence sets — measurements are not Economic Events.
 */
import {
  EvidenceRefWriteSchema,
  type EvidenceRefWrite,
} from "@agentbadge/econ-events";

import {
  deriveDeviceSigningAddress,
  deviceRefKey,
  type DeviceTrustRecord,
} from "../../../../config/device-trust";
import { EvidenceRefSchema, type EvidenceRef } from "../../process-runtime/types";
import { evidenceRootOf } from "../commitment/artifact";
import type { MeasurementObservationInput } from "./types";

const HEX64_RE = /^0x[0-9a-fA-F]{64}$/;
const ECON_WRITE_PROPERTIES = new Set(["temperature", "weight"]);

export const MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY =
  "MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY" as const;

export class MeasurementEvidenceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MeasurementEvidenceError";
    this.code = code;
  }
}

const normalizedArtifactHash = (artifactHash: string): string => {
  if (!HEX64_RE.test(artifactHash)) {
    throw new MeasurementEvidenceError(
      "MEASUREMENT_EVIDENCE_INVALID_HASH",
      "artifactHash must be 0x-prefixed 64-hex artifact digest",
    );
  }
  return artifactHash.toLowerCase();
};

/**
 * Canonical process EvidenceRef. `type` is the measurement property and
 * `issuer` is the original DEVICE ActorRef — no legacy downgrade here.
 * The output is schema-checked through the server's process/1 mirror before
 * it is returned; invalid adapter input fails fast instead of creating a
 * malformed process-surface reference.
 */
export function measurementToEvidenceRef(
  observation: MeasurementObservationInput,
  artifactHash: string,
  artifactUri: string,
): EvidenceRef {
  const candidate = {
    type: observation.property,
    hash: normalizedArtifactHash(artifactHash),
    issuer: observation.deviceRef,
    uri: artifactUri,
  };
  const parsed = EvidenceRefSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new MeasurementEvidenceError(
      "MEASUREMENT_EVIDENCE_INVALID",
      `canonical evidence ref invalid: ${parsed.error.issues[0]?.message ?? "schema rejection"}`,
    );
  }
  return parsed.data;
}

export type EconMeasurementEvidenceResult =
  | {
      supported: true;
      evidence: EvidenceRefWrite;
    }
  | {
      supported: false;
      code: typeof MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY;
      property: MeasurementObservationInput["property"];
      message: string;
    };

/**
 * Explicit adapter into the existing econ-events write shape. Only the
 * currently closed write enum values `temperature` and `weight` are supported.
 * Other measurement properties remain valid canonical artifact references but
 * return an explicit unsupported result — never silently map to `document`.
 *
 * The registered device record is required, not just an address argument, so
 * adapter callers cannot accidentally mint evidence for a deviceRef that was
 * not the exact registry identity accepted at ingest.
 */
export function toEconEvidenceRef(
  observation: MeasurementObservationInput,
  artifactHash: string,
  artifactUri: string,
  registeredDevice: DeviceTrustRecord,
  options: { label?: string } = {},
): EconMeasurementEvidenceResult {
  if (!ECON_WRITE_PROPERTIES.has(observation.property)) {
    return {
      supported: false,
      code: MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY,
      property: observation.property,
      message:
        `property "${observation.property}" has no direct econ-events write evidence type; ` +
        "keep the canonical artifact/EvidenceRef outside the econ write path or extend the enum consciously",
    };
  }

  if (deviceRefKey(observation.deviceRef) !== deviceRefKey(registeredDevice.deviceRef)) {
    throw new MeasurementEvidenceError(
      "MEASUREMENT_EVIDENCE_DEVICE_MISMATCH",
      "observation deviceRef does not match the registered device identity",
    );
  }
  const address = deriveDeviceSigningAddress(registeredDevice.deviceRef);
  if (!address || deriveDeviceSigningAddress(observation.deviceRef) !== address) {
    throw new MeasurementEvidenceError(
      "MEASUREMENT_EVIDENCE_DEVICE_MISMATCH",
      "registered device signing address cannot be derived or does not match",
    );
  }

  const parsed = EvidenceRefWriteSchema.safeParse({
    type: observation.property,
    hash: normalizedArtifactHash(artifactHash),
    issuer: {
      address,
      type: "device",
      ...(options.label !== undefined ? { label: options.label } : {}),
    },
    uri: artifactUri,
  });
  if (!parsed.success) {
    throw new MeasurementEvidenceError(
      "MEASUREMENT_EVIDENCE_INVALID",
      `econ evidence ref invalid: ${parsed.error.issues[0]?.message ?? "schema rejection"}`,
    );
  }
  return { supported: true, evidence: parsed.data };
}

/**
 * Evidence-root integration seam for measurement evidence sets. This is a
 * thin composition wrapper around the EPIC-237 implementation — sorting,
 * lowercase normalization, uniqueness, JCS and domain separation all remain
 * in `evidenceRootOf`; there is no parallel measurement digest algorithm.
 */
export function measurementEvidenceRootOf(
  evidenceRefs: readonly { hash: string }[],
): ReturnType<typeof evidenceRootOf> {
  for (const ref of evidenceRefs) {
    if (!HEX64_RE.test(ref.hash)) {
      throw new MeasurementEvidenceError(
        "MEASUREMENT_EVIDENCE_INVALID_HASH",
        "evidenceRoot inputs must be 0x-prefixed 64-hex artifact digests",
      );
    }
  }
  return evidenceRootOf({ evidenceRefs });
}
