/**
 * Quantity validation for split/merge operations (SLICE-239-3, positivity
 * hardening in 239-6 pre-audit). Exact decimal math only; no Number/float.
 */
import { canonicalDecimal, decimalEquals, sumDecimalStrings } from "./decimal";
import { ASSET_OPERATION_ERROR } from "./types";
import type { AssetOperationRejection, AssetQuantityInput } from "./types";

/** v1 exact-equality conservation over one UCUM unit across the operation. */
export function conservationRejection(
  total: AssetQuantityInput,
  parts: readonly AssetQuantityInput[],
  direction: "children" | "parents",
): AssetOperationRejection | null {
  const units = new Set([total.unit, ...parts.map((p) => p.unit)]);
  if (units.size !== 1) {
    return {
      code: ASSET_OPERATION_ERROR.UNIT_MISMATCH,
      message: "v1 exact conservation requires one UCUM unit across the operation",
      field: direction,
    };
  }
  const sum = sumDecimalStrings(parts.map((p) => p.quantity));
  if (sum === null) {
    return {
      code: ASSET_OPERATION_ERROR.INPUT_INVALID,
      message: "quantity must be a canonical decimal string",
      field: direction,
    };
  }
  if (!decimalEquals(sum, total.quantity)) {
    return {
      code: ASSET_OPERATION_ERROR.CONSERVATION_VIOLATION,
      message: `conservation violation: ${direction} sum ${sum} ${total.unit} != total ${total.quantity} ${total.unit}`,
      field: direction,
    };
  }
  return null;
}


/**
 * v1 lineage edges carry physical mass: every participant quantity must be
 * strictly positive. Without this, exact arithmetic conservation is
 * gameable — "60kg → 70kg + (-10kg)" balances numerically while minting
 * unbacked mass onto the 70kg child edge (pre-audit self-review finding).
 */
export function positiveQuantitiesRejection(
  participants: readonly AssetQuantityInput[],
  field: string,
): AssetOperationRejection | null {
  for (const participant of participants) {
    const canonical = canonicalDecimal(participant.quantity);
    if (canonical === null) continue; // malformed syntax is the conservation/input check's job
    if (canonical.startsWith("-") || canonical === "0") {
      return {
        code: ASSET_OPERATION_ERROR.INPUT_INVALID,
        message: "quantity must be a positive decimal string; zero/negative mass edges are forbidden in v1",
        field,
      };
    }
  }
  return null;
}

