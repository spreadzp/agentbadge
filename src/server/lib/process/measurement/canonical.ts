/**
 * SLICE-240-1 (D-235-37, D-240-Q2/Q13): canonicalization + digests.
 *
 * JCS = RFC 8785 via the `canonicalize` reference implementation — the
 * same library the process-contracts conformance vectors verify byte-exact
 * against the official corpus. NEVER ad-hoc JSON.stringify ordering and
 * never the asset/canonical-json.ts internal comparator (that one exists
 * only for operationEventRef identity comparison).
 *
 * Two digests are deliberately separate and named distinctly (D-240-Q2):
 * - signablePayload: JCS of the observation WITHOUT `signature` — the
 *   EIP-191 personal_sign message the device signs;
 * - artifactHash: keccak256(JCS(full artifact INCLUDING signature)) — the
 *   content-addressed dedupe/chain/evidence digest stored as Artifact.digest.
 */
import canonicalize from "canonicalize";
import { keccak256, stringToHex } from "viem";

import type { MeasurementObservationInput } from "./types";

/** RFC 8785 canonical JSON text. Undefined input/fields are not valid JSON —
 *  callers pass fully parsed plain objects only. */
export function jcsCanonical(value: unknown): string {
  const out = canonicalize(value);
  if (out === undefined) {
    throw new Error("jcsCanonical: value is not JSON-representable");
  }
  return out;
}

/** keccak256 of UTF-8 text, lowercase 0x-normalized. */
export function keccak256Hex(text: string): `0x${string}` {
  return keccak256(stringToHex(text));
}

/** Observation without the signature field — the signable payload object. */
export function unsignedObservation(
  observation: MeasurementObservationInput,
): Omit<MeasurementObservationInput, "signature"> {
  const { signature: _sig, ...unsigned } = observation;
  return unsigned;
}

/**
 * EIP-191 signable payload: the exact message string the device signs with
 * personal_sign — JCS of the unsigned observation. This is NOT the
 * artifactHash; naming is deliberate (D-240-Q2).
 */
export function measurementSignablePayload(
  observation: MeasurementObservationInput,
): string {
  return jcsCanonical(unsignedObservation(observation));
}

/** Canonical JSON text of the FULL artifact (with signature) — stored
 *  verbatim as Artifact.canonicalJson, the digest source of truth. */
export function measurementArtifactCanonicalJson(
  observation: MeasurementObservationInput,
): string {
  return jcsCanonical(observation);
}

/** artifactHash = keccak256(JCS(full artifact)) — dedupe/chain/evidence id. */
export function measurementArtifactHash(
  observation: MeasurementObservationInput,
): `0x${string}` {
  return keccak256Hex(measurementArtifactCanonicalJson(observation));
}

/** Normalize a hex64 digest to the lowercase 0x form used for storage. */
export function normalizeHex64(value: string): string {
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  return `0x${hex.toLowerCase()}`;
}
