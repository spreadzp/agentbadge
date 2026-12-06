import { createHash } from "node:crypto";
export const GATE_COMMITMENT_DOMAIN_SEPARATOR = "agentbadge.gate";
function canonicalize(value) {
    if (value === null)
        return "null";
    if (typeof value === "boolean")
        return value ? "true" : "false";
    if (typeof value === "number") {
        if (!Number.isFinite(value))
            throw new Error("non-finite number in canonical input");
        return JSON.stringify(value);
    }
    if (typeof value === "string")
        return JSON.stringify(value);
    if (Array.isArray(value)) {
        const items = value.map((item) => canonicalize(item)).sort();
        return `[${items.join(",")}]`;
    }
    if (typeof value === "object") {
        const entries = Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
        return `{${entries.join(",")}}`;
    }
    throw new Error(`uncanonicalizable value type: ${typeof value}`);
}
export function canonicalizeGateInput(input) {
    return canonicalize(input);
}
export function qualityGateCommitmentDigest(input) {
    const preimage = GATE_COMMITMENT_DOMAIN_SEPARATOR + "\u0000" + canonicalizeGateInput(input);
    return createHash("sha256").update(preimage, "utf8").digest("hex");
}
