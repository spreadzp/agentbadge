/** SLICE-240-1: observation EIP-191 signature validation. */
import { recoverMessageAddress } from "viem";

import { measurementSignablePayload } from "./canonical";
import { rejectionOutcome } from "./outcome";
import {
  MEASUREMENT_ERROR,
  type MeasurementObservationInput,
  type MeasurementRejection,
} from "./types";

export type ObservationSignatureValidation =
  | { ok: true; signer: string }
  | { ok: false; outcome: { ok: false; rejection: MeasurementRejection } };

/** Verify the strict ECDSA EIP-191 observation signature. Transport auth may
 *  accept ERC-1271 smart wallets, but measurement devices v1 are EOAs: the
 *  recovered observation signer must be the exact registry key (D-240-Q15). */
export async function validateObservationSignature(
  observation: MeasurementObservationInput,
): Promise<ObservationSignatureValidation> {
  if (observation.signature.scheme !== "eip191") {
    return {
      ok: false,
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.SIGNATURE_INVALID,
        `unsupported signature scheme: ${observation.signature.scheme} (expected eip191)`,
        { field: "signature.scheme" },
      ),
    };
  }
  try {
    const signer = (
      await recoverMessageAddress({
        message: measurementSignablePayload(observation),
        signature: observation.signature.value as `0x${string}`,
      })
    ).toLowerCase();
    return { ok: true, signer };
  } catch {
    return {
      ok: false,
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.SIGNATURE_INVALID,
        "observation signature does not recover a signer",
        { field: "signature" },
      ),
    };
  }
}
