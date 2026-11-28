/**
 * SLICE-237-2: portable digests — the DigestDescriptor mirror + the
 * computation the contracts package deliberately left to EPIC-237
 * (v1/digests.ts: "a TYPE, not a computation").
 *
 *   value = SHA-256(`${domainSeparator}:${canonicalJson(definition)}`)
 *
 * The separator is hashed INTO the input — same bytes under different
 * separators give different digests (D-235-19 landmine: policyHash ≠
 * criteriaDigest ≠ evidenceRoot). canonicalJson (eaas/verdict.ts) is
 * the codebase's sorted-key deterministic JSON: for the values bound
 * today — ascii ids, hashes, rule literals — it coincides with
 * RFC 8785; full JCS vectors land with the conformance suite
 * (D-235-24). The server does NOT link @agentbadge/process-contracts
 * (D-235-12) — the emitted shape is the lockstep mirror.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../../eaas/verdict";

/** Mirror of DIGEST_DOMAIN_SEPARATORS (process-contracts v1/digests). */
export const DIGEST_DOMAIN_SEPARATORS = {
  POLICY: "agentbadge.policy",
  ACCEPTANCE_CRITERIA: "agentbadge.acceptance-criteria",
  EVIDENCE_ROOT: "agentbadge.evidence-root",
} as const;
export type DigestDomainSeparator =
  (typeof DIGEST_DOMAIN_SEPARATORS)[keyof typeof DIGEST_DOMAIN_SEPARATORS];

const DIGEST_VALUE_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/** Mirror of DigestDescriptorSchema (process-contracts v1/digests). */
export const DigestDescriptorSchema = z
  .object({
    canonicalization: z.literal("RFC8785"),
    hashAlgorithm: z.literal("SHA-256"),
    domainSeparator: z.enum([
      DIGEST_DOMAIN_SEPARATORS.POLICY,
      DIGEST_DOMAIN_SEPARATORS.ACCEPTANCE_CRITERIA,
      DIGEST_DOMAIN_SEPARATORS.EVIDENCE_ROOT,
    ]),
    value: z.string().regex(DIGEST_VALUE_RE),
  })
  .strict();
export interface DigestDescriptor {
  canonicalization: "RFC8785";
  hashAlgorithm: "SHA-256";
  domainSeparator: DigestDomainSeparator;
  /** 0x-prefixed 64-hex sha256. */
  value: string;
}

/**
 * portableDigest(separator, definition) — the v1 binding: utf8 concat
 * of `${separator}:${canonicalJson(definition)}` under sha256, 0x-hex.
 * Deterministic, framing-free, cross-language trivial — conformance
 * vectors pin the rule down package-side.
 */
export function portableDigest(
  domainSeparator: DigestDomainSeparator,
  definition: unknown,
): DigestDescriptor {
  const value =
    "0x" +
    createHash("sha256")
      .update(`${domainSeparator}:${canonicalJson(definition)}`, "utf8")
      .digest("hex");
  return {
    canonicalization: "RFC8785",
    hashAlgorithm: "SHA-256",
    domainSeparator,
    value,
  };
}
