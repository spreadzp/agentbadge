/** SLICE-240-4 shared document fixtures. */
import { createHash } from "node:crypto";

import { keccak256 } from "viem";

import type { DocumentArtifactInput } from "../../src/server/lib/process/document/types";

export const DOCUMENT_TEST_RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const DOCUMENT_WALLET = "0x00000000000000000000000000000000000000d0";

export function documentBytes(label: string, size?: number): Uint8Array {
  const prefix = new TextEncoder().encode(`document:${label}:${DOCUMENT_TEST_RUN}:`);
  if (size === undefined) return prefix;
  const out = new Uint8Array(size);
  out.set(prefix.subarray(0, Math.min(prefix.length, size)));
  for (let i = prefix.length; i < size; i += 1) out[i] = i % 251;
  return out;
}

export function documentArtifactFor(
  bytes: Uint8Array,
  overrides: Partial<DocumentArtifactInput> = {},
): DocumentArtifactInput {
  return {
    schema: "document-artifact/1",
    documentType: "supply-chain.packing-list",
    contentDigest: {
      algorithm: "sha256",
      value: `0x${createHash("sha256").update(bytes).digest("hex")}`,
    },
    uri: "ipfs://bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    mimeType: "application/pdf",
    issuer: {
      type: "ORGANIZATION",
      externalReferences: [
        {
          namespace: "eip155:5042002",
          referenceType: "wallet",
          value: DOCUMENT_WALLET,
        },
      ],
    },
    issuedAt: "2026-12-02T14:00:00.000Z",
    ...overrides,
  };
}

export function documentUploadBody(
  artifact: DocumentArtifactInput,
  bytes: Uint8Array,
): { artifact: DocumentArtifactInput; bytesBase64: string } {
  return {
    artifact,
    bytesBase64: Buffer.from(bytes).toString("base64"),
  };
}

export function documentArtifactForKeccak(
  bytes: Uint8Array,
  overrides: Partial<DocumentArtifactInput> = {},
): DocumentArtifactInput {
  const base = documentArtifactFor(bytes, overrides);
  return {
    ...base,
    contentDigest: { algorithm: "keccak256", value: keccak256(bytes) },
  };
}
