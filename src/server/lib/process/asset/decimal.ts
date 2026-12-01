/**
 * Exact decimal-string arithmetic for asset quantities (SLICE-239-3).
 * Money helpers elsewhere are fixed 6dp; physical quantities are arbitrary
 * precision decimal strings. Only BigInt integer math is used — never Number.
 */
import { DECIMAL_STRING_RE } from "./types";

interface DecimalParts {
  negative: boolean;
  digits: string;
  scale: number;
}

function parseDecimal(value: string): DecimalParts | null {
  if (!DECIMAL_STRING_RE.test(value)) return null;
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const [intPart, fracPart = ""] = unsigned.split(".");
  return {
    negative,
    digits: `${intPart}${fracPart}`,
    scale: fracPart.length,
  };
}

/** Canonical numeric string: trailing fractional zeroes are insignificant. */
export function canonicalDecimal(value: string): string | null {
  const parsed = parseDecimal(value);
  if (!parsed) return null;
  const padded = parsed.digits.padStart(parsed.scale + 1, "0");
  const intPart = padded.slice(0, padded.length - parsed.scale) || "0";
  const fracPart = parsed.scale
    ? padded.slice(-parsed.scale).replace(/0+$/, "")
    : "";
  const zero = BigInt(parsed.digits) === 0n;
  const sign = parsed.negative && !zero ? "-" : "";
  return `${sign}${intPart}${fracPart ? `.${fracPart}` : ""}`;
}

/** Exact sum of canonical decimal strings; null if any input is malformed. */
export function sumDecimalStrings(values: readonly string[]): string | null {
  const parsed = values.map(parseDecimal);
  if (parsed.some((p) => p === null)) return null;
  const parts = parsed as DecimalParts[];
  const scale = Math.max(0, ...parts.map((p) => p.scale));
  let sum = 0n;
  for (const p of parts) {
    const scaled = BigInt(p.digits) * 10n ** BigInt(scale - p.scale);
    sum += p.negative ? -scaled : scaled;
  }
  const negative = sum < 0n;
  const abs = negative ? -sum : sum;
  const raw = abs.toString().padStart(scale + 1, "0");
  const intPart = raw.slice(0, raw.length - scale) || "0";
  const fracPart = scale ? raw.slice(-scale).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${intPart}${fracPart ? `.${fracPart}` : ""}`;
}

/** Numeric equality, not representation equality ("60" == "60.000"). */
export function decimalEquals(a: string, b: string): boolean {
  const ca = canonicalDecimal(a);
  const cb = canonicalDecimal(b);
  return ca !== null && ca === cb;
}
