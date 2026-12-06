import { createHash } from "node:crypto";
import type { GateInput } from "./input";

/**
 * Canonicalization (owner decision 10): deterministic byte-level preimage.
 * - object keys sorted recursively (JCS-style), `undefined` omitted;
 * - all collections in GateInput are semantically unordered, so arrays are
 *   sorted by their canonical representation — ordering noise never affects
 *   the digest;
 * - decimals are already canonical strings at parse time (never JS numbers);
 * - timestamps are already canonical ISO UTC strings.
 *
 * Preimage: UTF8("agentbadge.gate") || 0x00 || UTF8(canonicalJson).
 * Digest: SHA-256, lowercase hex. Domain separator applied exactly once.
 */
export const GATE_COMMITMENT_DOMAIN_SEPARATOR = "agentbadge.gate";

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in canonical input");
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalize(item)).sort();
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`uncanonicalizable value type: ${typeof value}`);
}

export function canonicalizeGateInput(input: GateInput): string {
  return canonicalize(input);
}

export function qualityGateCommitmentDigest(input: GateInput): string {
  const preimage = GATE_COMMITMENT_DOMAIN_SEPARATOR + "\u0000" + canonicalizeGateInput(input);
  return createHash("sha256").update(preimage, "utf8").digest("hex");
}
