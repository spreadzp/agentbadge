/**
 * EPIC-268 / SLICE-268-02 — runtime limits on Map Packages (G63).
 *
 * Declarative JSON is not safe by itself (r5 11.7): the package is
 * bounded on serialized size, object counts, coordinate ranges (in
 * the schema), arbitrary URLs (deep string scan — a URL anywhere is
 * rejected, not just in declared fields), and asset-type whitelist.
 * These run BEFORE schema/compat in the mount pipeline — a hostile
 * or sloppy package is refused before it reaches a mount.
 */
import { ALLOWED_ASSET_EXTENSIONS } from "./map-package";
import { MountError } from "./mount";

export const PACKAGE_MAX_BYTES = 64 * 1024;
export const PACKAGE_MAX_POSITIONS = 512;
export const PACKAGE_MAX_STYLE_KEYS = 64;
export const PACKAGE_MAX_TEXT_FIELD = 512;

/** Any string value that is (or embeds) a URL — arbitrary URLs are
 *  banned from packages wholesale (G63). Asset refs are paths under
 *  /maps-assets/ and never match this. */
const URLISH = /(?:https?:|javascript:|data:|file:|wss?:)\S*|:\/\/\S+/i;

export type PackageLimitCode =
  | "PACKAGE_OVERSIZE"
  | "TOO_MANY_OBJECTS"
  | "URL_NOT_ALLOWED"
  | "UNKNOWN_ASSET_TYPE"
  | "TEXT_TOO_LONG";

interface LimitIssue {
  code: PackageLimitCode;
  detail: string;
}

function* walkStrings(
  node: unknown,
  path: string[] = [],
): Generator<{ path: string[]; value: string }> {
  if (typeof node === "string") {
    yield { path, value: node };
  } else if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      yield* walkStrings(node[i], [...path, String(i)]);
    }
  } else if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      yield* walkStrings(v, [...path, k]);
    }
  }
}

const join = (p: string[]) => p.join(".");

/**
 * Validate a parsed-but-untrusted package object against runtime
 * limits. Throws MountError with a concrete reason on first breach —
 * callers map it to the mount refusal screen (G34/G63).
 */
export function checkPackageLimits(pkg: unknown, serializedBytes: number) {
  const issues: LimitIssue[] = [];

  if (serializedBytes > PACKAGE_MAX_BYTES) {
    issues.push({
      code: "PACKAGE_OVERSIZE",
      detail: `${serializedBytes}B > ${PACKAGE_MAX_BYTES}B cap`,
    });
  }

  const p = pkg as Record<string, unknown>;
  const scene = p?.scene as Record<string, unknown> | undefined;
  const positions = scene?.positions;
  if (Array.isArray(positions) && positions.length > PACKAGE_MAX_POSITIONS) {
    issues.push({
      code: "TOO_MANY_OBJECTS",
      detail: `positions ${positions.length} > ${PACKAGE_MAX_POSITIONS}`,
    });
  }
  const pres = p?.presentation as Record<string, unknown> | undefined;
  for (const key of ["nodeLabels", "edgeStyles", "assetStyles"] as const) {
    const rec = pres?.[key];
    if (
      rec !== null &&
      typeof rec === "object" &&
      Object.keys(rec as object).length > PACKAGE_MAX_STYLE_KEYS
    ) {
      issues.push({
        code: "TOO_MANY_OBJECTS",
        detail: `${key} ${Object.keys(rec as object).length} > ${PACKAGE_MAX_STYLE_KEYS}`,
      });
    }
  }

  for (const { path, value } of walkStrings(pkg)) {
    if (value.length > PACKAGE_MAX_TEXT_FIELD) {
      issues.push({
        code: "TEXT_TOO_LONG",
        detail: `${join(path)} ${value.length}ch > ${PACKAGE_MAX_TEXT_FIELD}`,
      });
      continue; // a huge string need not also be URL-scanned
    }
    if (URLISH.test(value)) {
      // Allowlist paths under /maps-assets/ are the only tolerated
      // asset reference — a URL anywhere else is an arbitrary URL.
      if (!value.startsWith("/maps-assets/")) {
        issues.push({
          code: "URL_NOT_ALLOWED",
          detail: `${join(path)} carries a URL`,
        });
      }
    }
    if (value.startsWith("/maps-assets/")) {
      const ok = ALLOWED_ASSET_EXTENSIONS.some((ext) =>
        value.toLowerCase().endsWith(ext),
      );
      if (!ok) {
        issues.push({
          code: "UNKNOWN_ASSET_TYPE",
          detail: `${join(path)} extension not in asset whitelist`,
        });
      }
    }
  }

  if (issues.length > 0) {
    const first = issues[0]!;
    throw new MountError(
      first.code,
      `package limits violated: ${issues
        .map((i) => `${i.code}(${i.detail})`)
        .join("; ")
        .slice(0, 480)}`,
    );
  }
}
