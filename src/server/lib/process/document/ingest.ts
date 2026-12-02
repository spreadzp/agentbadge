/**
 * SLICE-240-4: DocumentArtifact evidence upload service.
 *
 * Pure service with injected ArtifactStore. Validation order is decided:
 * strict artifact schema → strict canonical base64/cap → declared digest
 * recompute over exact bytes → artifactHash canonicalization → one ArtifactStore
 * write carrying canonicalJson+bytes. contentDigest proves byte content;
 * artifactHash identifies the immutable typed artifact wrapper. They are
 * deliberately distinct names and values (D-240-Q8).
 */
import type { ArtifactStore } from "@agentbadge/database";

import {
  digestEquals,
  documentArtifactCanonicalJson,
  documentArtifactHash,
  documentContentDigest,
  normalizedDocumentDigest,
} from "./canonical";
import {
  DOCUMENT_ARTIFACT_KIND,
  DOCUMENT_ERROR,
  DOCUMENT_MAX_BYTES,
  DocumentArtifactInputSchema,
  DocumentUploadInputSchema,
  type DocumentArtifactInput,
  type DocumentErrorCode,
  type DocumentIngestResult,
} from "./types";

export interface DocumentIngestDeps {
  artifacts: ArtifactStore;
  /** Deployment origin/path used for the server-hosted artifact URL. */
  artifactBaseUrl?: string;
}

const reject = (
  code: DocumentErrorCode,
  message: string,
  field?: string,
): DocumentIngestResult => ({
  ok: false,
  rejection: { code, message, ...(field ? { field } : {}) },
});

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeCanonicalBase64(value: string): Uint8Array | null {
  if (!BASE64_RE.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  // Strict canonical form: non-zero padding bits and ignored characters are
  // not accepted as alternate encodings of the same byte string.
  if (bytes.toString("base64") !== value) return null;
  return new Uint8Array(bytes);
}

function artifactUrl(deps: DocumentIngestDeps, artifactDigest: string): string {
  const base = deps.artifactBaseUrl ?? "https://agentbadge.xyz/api/v1/artifacts";
  return `${base.replace(/\/$/, "")}/${artifactDigest}`;
}

export async function ingestDocument(
  rawInput: unknown,
  deps: DocumentIngestDeps,
): Promise<DocumentIngestResult> {
  const wrapper = DocumentUploadInputSchema.safeParse(rawInput);
  if (!wrapper.success) {
    const first = wrapper.error.issues[0];
    const oversized =
      first?.code === "too_big" && first.path.join(".") === "bytesBase64";
    return reject(
      oversized ? DOCUMENT_ERROR.BYTES_TOO_LARGE : DOCUMENT_ERROR.SCHEMA_INVALID,
      oversized
        ? `document bytes exceed ${DOCUMENT_MAX_BYTES} byte cap`
        : `document upload failed schema validation: ${first?.path.join(".") ?? ""} ${first?.message ?? "invalid"}`,
      first?.path.join(".") || undefined,
    );
  }

  const parsed = DocumentArtifactInputSchema.safeParse(wrapper.data.artifact);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return reject(
      DOCUMENT_ERROR.SCHEMA_INVALID,
      `artifact failed DocumentArtifact validation: ${first?.path.join(".") ?? ""} ${first?.message ?? "invalid"}`,
      `artifact.${first?.path.join(".") || ""}`.replace(/\.$/, ""),
    );
  }
  const artifact = parsed.data;

  const bytes = decodeCanonicalBase64(wrapper.data.bytesBase64);
  if (bytes === null) {
    return reject(
      DOCUMENT_ERROR.BASE64_INVALID,
      "bytesBase64 is not canonical padded base64",
      "bytesBase64",
    );
  }
  if (bytes.byteLength > DOCUMENT_MAX_BYTES) {
    return reject(
      DOCUMENT_ERROR.BYTES_TOO_LARGE,
      `document bytes exceed ${DOCUMENT_MAX_BYTES} byte cap`,
      "bytesBase64",
    );
  }

  const computed = documentContentDigest(bytes, artifact.contentDigest.algorithm);
  if (computed === null) {
    return reject(
      DOCUMENT_ERROR.DIGEST_ALGORITHM_UNSUPPORTED,
      `unsupported contentDigest algorithm ${artifact.contentDigest.algorithm}`,
      "artifact.contentDigest.algorithm",
    );
  }
  const declared = normalizedDocumentDigest(artifact.contentDigest.value);
  if (!digestEquals(declared, computed)) {
    return reject(
      DOCUMENT_ERROR.DIGEST_MISMATCH,
      "declared contentDigest does not match the uploaded bytes",
      "artifact.contentDigest.value",
    );
  }

  let artifactHash: `0x${string}`;
  let canonicalJson: string;
  try {
    canonicalJson = documentArtifactCanonicalJson(artifact);
    artifactHash = documentArtifactHash(artifact);
  } catch {
    return reject(
      DOCUMENT_ERROR.SCHEMA_INVALID,
      "artifact cannot be RFC 8785 canonicalized",
    );
  }

  const existing = await deps.artifacts.getArtifact(artifactHash);
  const hadBytes = existing?.bytes !== null && existing?.bytes !== undefined;
  try {
    await deps.artifacts.putArtifact({
      digest: artifactHash,
      kind: DOCUMENT_ARTIFACT_KIND,
      canonicalJson,
      bytes,
    });
  } catch (err) {
    if ((err as { code?: string }).code !== "ARTIFACT_CONFLICT") throw err;
    return reject(
      DOCUMENT_ERROR.ARTIFACT_CONFLICT,
      "artifact digest already exists with different immutable content",
    );
  }

  return {
    ok: true,
    duplicate: existing !== null && hadBytes,
    bytesAttached: existing !== null && !hadBytes,
    artifactDigest: artifactHash,
    contentDigest: declared,
    artifactUri: artifactUrl(deps, artifactHash),
    bytes: bytes.byteLength,
  };
}

/** Parse a stored document artifact for bytes download metadata. */
export function parseStoredDocumentArtifact(canonicalJson: string): DocumentArtifactInput | null {
  try {
    const parsed = DocumentArtifactInputSchema.safeParse(JSON.parse(canonicalJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
