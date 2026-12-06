/**
 * Canonical decimal-string semantics (owner decision 9): decimals exist only
 * as strings, never binary floats. `-0` normalizes to `0`; trailing fractional
 * zeros are stripped so `5.50` and `5.5` are the same semantic value.
 */
export const DECIMAL_STRING_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;

export function normalizeDecimalString(value: string): string {
  if (!DECIMAL_STRING_RE.test(value)) {
    throw new Error(`invalid decimal string: ${value}`);
  }
  const negative = value.startsWith("-");
  const unsigned = value.replace(/^-/, "");
  const [intPart, fracPart = ""] = unsigned.split(".");
  const frac = fracPart.replace(/0+$/, "");
  const digits = frac.length > 0 ? `${intPart}.${frac}` : intPart;
  const isZero = /^0+(\.0+)?$/.test(digits);
  if (isZero) return "0";
  return negative ? `-${digits}` : digits;
}

/** Numeric comparison of canonical decimal strings without binary floats. */
export function compareDecimalStrings(a: string, b: string): number {
  const na = normalizeDecimalString(a);
  const nb = normalizeDecimalString(b);
  const negA = na.startsWith("-");
  const negB = nb.startsWith("-");
  if (negA !== negB) return negA ? -1 : 1;
  const parse = (value: string) => {
    const unsigned = value.replace(/^-/, "");
    const [intPart, fracPart = ""] = unsigned.split(".");
    return { intPart, fracPart };
  };
  const x = parse(na);
  const y = parse(nb);
  let cmp = x.intPart.length - y.intPart.length;
  if (cmp === 0) cmp = x.intPart < y.intPart ? -1 : x.intPart > y.intPart ? 1 : 0;
  if (cmp === 0) {
    const width = Math.max(x.fracPart.length, y.fracPart.length);
    const fx = x.fracPart.padEnd(width, "0");
    const fy = y.fracPart.padEnd(width, "0");
    cmp = fx < fy ? -1 : fx > fy ? 1 : 0;
  }
  if (cmp === 0) return 0;
  const ordered = cmp < 0 ? -1 : 1;
  return negA ? -ordered : ordered;
}
