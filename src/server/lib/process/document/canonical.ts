/** SLICE-240-4: document canonicalization and digest helpers. */
import { createHash, timingSafeEqual } from "node:crypto";

import { keccak256 } from "viem";

import { jcsCanonical, keccak256Hex, normalizeHex64 } from "../measurement/canonical";
import type { DocumentArtifactInput } from "./types";

/** Canonical JSON text of the FULL artifact (including optional signature). */
export function documentArtifactCanonicalJson(
  artifact: DocumentArtifactInput,
): string {
  return jcsCanonical(artifact);
}

/** artifactHash = keccak256(JCS(full artifact)); distinct from contentDigest. */
export function documentArtifactHash(
  artifact: DocumentArtifactInput,
): `0x${string}` {
  return keccak256Hex(documentArtifactCanonicalJson(artifact));
}

export function normalizedDocumentDigest(value: string): `0x${string}` {
  return normalizeHex64(value) as `0x${string}`;
}

/** Recompute raw document bytes using the artifact-declared algorithm.
 *  Unsupported algorithms are explicit domain rejections, never silent sha256. */
export function documentContentDigest(
  bytes: Uint8Array,
  algorithm: string,
): `0x${string}` | null {
  if (algorithm === "sha256") {
    return `0x${createHash("sha256").update(bytes).digest("hex")}`;
  }
  if (algorithm === "keccak256") {
    return keccak256(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }
  return null;
}

export function digestEquals(left: string, right: string): boolean {
  const a = Buffer.from(normalizeHex64(left).slice(2), "hex");
  const b = Buffer.from(normalizeHex64(right).slice(2), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
