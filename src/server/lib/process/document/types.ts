/**
 * SLICE-240-4 (D-240-Q8/Q9): DocumentArtifact upload contracts.
 *
 * Zod schemas MIRROR packages/process-contracts/src/v1/document-artifact.ts
 * (the server does not link the contracts package — D-235-12 convention).
 * Runtime hardening rejects Unicode-control/lone-surrogate text at the schema
 * boundary so attacker input cannot become PostgreSQL/canonicalization 500s.
 */
import { z } from "zod";

import {
  isControlFreeUnicode,
  isWellFormedUnicode,
} from "../measurement/types";

export const DOCUMENT_ARTIFACT_SCHEMA_ID = "document-artifact/1";
export const DOCUMENT_ARTIFACT_KIND = "document-artifact/1";
export const DOCUMENT_MAX_BYTES = 256 * 1024;
export const DOCUMENT_MAX_BASE64_CHARS = Math.ceil(DOCUMENT_MAX_BYTES / 3) * 4;

const DOC_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const MIME_RE = /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/i;
const HEX64_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const HEX_RE = /^(0x)?[0-9a-fA-F]+$/;
const NAMESPACE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const REFERENCE_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const WELL_FORMED_MESSAGE = "string must be Unicode well-formed";
const CONTROL_FREE_MESSAGE = "string must not contain C0/DEL control characters";
const safeText = (schema: z.ZodString) =>
  schema
    .refine(isWellFormedUnicode, WELL_FORMED_MESSAGE)
    .refine(isControlFreeUnicode, CONTROL_FREE_MESSAGE);

const URI_PROTOCOLS = new Set(["http:", "https:", "ipfs:", "ar:"]);
const contractUri = z
  .url()
  .max(512)
  .refine((u) => {
    try {
      const parsed = new URL(u);
      if (!URI_PROTOCOLS.has(parsed.protocol)) return false;
      if (parsed.username || parsed.password) return false;
      return !(
        (parsed.protocol === "ipfs:" || parsed.protocol === "ar:") &&
        (parsed.host + parsed.pathname).replace(/\//g, "") === ""
      );
    } catch {
      return false;
    }
  }, "uri scheme must be http(s), ipfs, or ar — no credentials, non-empty resource");

export const DocumentDigestSchema = z
  .object({
    algorithm: safeText(z.string().min(1).max(32)),
    value: z.string().regex(HEX64_RE),
  })
  .strict();
export type DocumentDigest = z.infer<typeof DocumentDigestSchema>;

export const DocumentExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255).regex(NAMESPACE_RE),
    referenceType: z.string().min(1).max(64).regex(REFERENCE_TYPE_RE),
    value: safeText(z.string().min(1).max(512)),
  })
  .strict();
export type DocumentExternalReference = z.infer<typeof DocumentExternalReferenceSchema>;

export const DocumentIssuerSchema = z
  .object({
    type: z.enum(["HUMAN", "ORGANIZATION", "AI_AGENT", "DEVICE", "SERVICE", "SYSTEM"]),
    externalReferences: z.array(DocumentExternalReferenceSchema).min(1).max(64),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.externalReferences.forEach((ref, i) => {
      const key = `${ref.namespace}${ref.referenceType}${ref.value}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["externalReferences", i],
          message: "duplicate external reference (namespace+referenceType+value)",
        });
      }
      seen.add(key);
    });
  });

export const DocumentSignatureSchema = z
  .object({
    scheme: safeText(z.string().min(1).max(64)),
    value: z.string().min(1).max(1024).regex(HEX_RE),
  })
  .strict();

/** Strict mirror of DocumentArtifactSchema. The optional signature is stored
 *  as declared evidence metadata; 240-4 does not claim semantic verification. */
export const DocumentArtifactInputSchema = z
  .object({
    schema: z.literal(DOCUMENT_ARTIFACT_SCHEMA_ID),
    documentType: safeText(z.string().min(3).max(128).regex(DOC_TYPE_RE)),
    contentDigest: DocumentDigestSchema,
    uri: contractUri,
    mimeType: safeText(z.string().min(3).max(128).regex(MIME_RE)),
    issuer: DocumentIssuerSchema,
    issuedAt: z.iso.datetime({ offset: true }),
    signature: DocumentSignatureSchema.optional(),
  })
  .strict();
export type DocumentArtifactInput = z.infer<typeof DocumentArtifactInputSchema>;

export const DocumentUploadInputSchema = z
  .object({
    artifact: z.unknown(),
    bytesBase64: z.string().max(DOCUMENT_MAX_BASE64_CHARS),
  })
  .strict();
export type DocumentUploadInput = z.infer<typeof DocumentUploadInputSchema>;

export const DOCUMENT_ERROR = {
  SCHEMA_INVALID: "DOCUMENT_SCHEMA_INVALID",
  BASE64_INVALID: "DOCUMENT_BASE64_INVALID",
  BYTES_TOO_LARGE: "DOCUMENT_BYTES_TOO_LARGE",
  DIGEST_ALGORITHM_UNSUPPORTED: "DOCUMENT_DIGEST_ALGORITHM_UNSUPPORTED",
  DIGEST_MISMATCH: "DOCUMENT_DIGEST_MISMATCH",
  ARTIFACT_CONFLICT: "DOCUMENT_ARTIFACT_CONFLICT",
} as const;
export type DocumentErrorCode = (typeof DOCUMENT_ERROR)[keyof typeof DOCUMENT_ERROR];

export interface DocumentRejection {
  code: DocumentErrorCode;
  message: string;
  field?: string;
}

export interface DocumentAcceptance {
  ok: true;
  /** true when the same artifact digest and bytes were already present. */
  duplicate: boolean;
  /** true when the immutable artifact existed and this upload attached its bytes. */
  bytesAttached: boolean;
  /** keccak256(JCS(full DocumentArtifact)) — Artifact.digest / artifact URL id. */
  artifactDigest: string;
  /** digest of the uploaded raw document bytes, normalized lowercase 0x hex. */
  contentDigest: string;
  artifactUri: string;
  bytes: number;
}

export type DocumentIngestResult =
  | DocumentAcceptance
  | { ok: false; rejection: DocumentRejection };
