/**
 * SLICE-240-4 (D-240-Q8/Q9): document evidence upload HTTP surface.
 *
 * Transport wallet auth prevents anonymous storage abuse. It is deliberately
 * NOT a semantic proof about the document issuer: DocumentArtifact.issuer and
 * optional signature remain declared artifact metadata. The server only proves
 * that uploaded bytes match the declared contentDigest and stores them under
 * the distinct artifactHash.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { describeRoute } from "hono-openapi";

import { errorResponse } from "../../lib/error-response";
import { ErrorCodes } from "../../lib/error-codes";
import { requireWalletSig, type AgentAuthVariables } from "../../middleware/agent-auth";
import { createRateLimiter, type RateLimitStore } from "../../middleware/rate-limit";
import type { ArtifactStore } from "@agentbadge/database";
import { ingestDocument } from "../../lib/process/document/ingest";
import {
  DOCUMENT_ERROR,
  type DocumentErrorCode,
} from "../../lib/process/document/types";

/** 256KB raw bytes become ~350KB canonical base64. The typed artifact is
 *  schema-bounded but can carry up to 64 external references, so 448KB is the
 *  outer transport cap; the security-relevant raw-byte cap stays exactly 256KB. */
export const DOCUMENT_BODY_CAP_BYTES = 448 * 1024;

const DOCUMENT_REQUEST_EXAMPLE = {
  artifact: {
    schema: "document-artifact/1",
    documentType: "supply-chain.packing-list",
    contentDigest: {
      algorithm: "sha256",
      value: "0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    },
    uri: "ipfs://bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    mimeType: "application/pdf",
    issuer: {
      type: "ORGANIZATION",
      externalReferences: [
        {
          namespace: "eip155:5042002",
          referenceType: "wallet",
          value: "0x0000000000000000000000000000000000000001",
        },
      ],
    },
    issuedAt: "2026-12-02T14:00:00.000Z",
  },
  bytesBase64: "dGVzdA==",
};

const DOCUMENT_ACCEPTED_EXAMPLE = {
  ok: true,
  duplicate: false,
  bytesAttached: false,
  artifactDigest: "0x2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  contentDigest: "0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  artifactUri: "https://agentbadge.xyz/api/v1/artifacts/0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  bytes: 4,
};

const REJECTION_HTTP: Record<DocumentErrorCode, number> = {
  [DOCUMENT_ERROR.SCHEMA_INVALID]: 422,
  [DOCUMENT_ERROR.BASE64_INVALID]: 422,
  [DOCUMENT_ERROR.BYTES_TOO_LARGE]: 413,
  [DOCUMENT_ERROR.DIGEST_ALGORITHM_UNSUPPORTED]: 422,
  [DOCUMENT_ERROR.DIGEST_MISMATCH]: 422,
  [DOCUMENT_ERROR.ARTIFACT_CONFLICT]: 409,
};

export interface DocumentRoutesDeps {
  artifacts: ArtifactStore;
  artifactBaseUrl?: string;
  rateLimitStore?: RateLimitStore;
}

export function createDocumentRoutes(
  deps: DocumentRoutesDeps,
): Hono<{ Variables: AgentAuthVariables }> {
  const routes = new Hono<{ Variables: AgentAuthVariables }>();

  routes.post(
    "/api/v1/documents",
    describeRoute({
      description:
        "Upload a typed DocumentArtifact plus raw evidence bytes. The server recomputes " +
        "the declared contentDigest over exact bytes (sha256/keccak256), stores canonical " +
        "artifact JSON and bytes atomically in the content-addressed artifact store, and " +
        "returns the distinct artifactHash. Reference-valid is not content-verified in the " +
        "semantic sense and no document-content truth claim is made.",
      requestBody: {
        required: true,
        content: { "application/json": { example: DOCUMENT_REQUEST_EXAMPLE } },
      },
      responses: {
        201: {
          description: "Stored — artifactHash/contentDigest/artifactUri returned",
          content: { "application/json": { example: DOCUMENT_ACCEPTED_EXAMPLE } },
        },
        200: {
          description: "Idempotent duplicate — same artifact digest and bytes already stored",
          content: { "application/json": { example: { ...DOCUMENT_ACCEPTED_EXAMPLE, duplicate: true } } },
        },
        400: { description: "Malformed JSON body" },
        401: { description: "Transport wallet signature missing/invalid" },
        409: { description: "Artifact digest conflict (stable code in body)" },
        413: { description: "Body/bytes over cap" },
        422: { description: "Domain rejection — stable DOCUMENT_* code in body" },
      },
    }),
    // Storage abuse guard: cap request rate before the large body is buffered.
    // IP+route is only a first line; distributed sybil upload quota is a 240-6
    // production-hardening question, not silently solved here.
    createRateLimiter({
      max: 12,
      keyBy: "ip+route",
      ...(deps.rateLimitStore ? { store: deps.rateLimitStore } : {}),
    }),
    bodyLimit({
      maxSize: DOCUMENT_BODY_CAP_BYTES,
      onError: (c) => errorResponse(c, 413, ErrorCodes.PAYLOAD_TOO_LARGE, "document body over 448KB cap"),
    }),
    requireWalletSig(),
    async (c) => {
      let rawText: string;
      try {
        rawText = await c.req.text();
      } catch {
        return errorResponse(c, 400, ErrorCodes.INVALID_JSON, "unreadable request body");
      }
      if (Buffer.byteLength(rawText, "utf8") > DOCUMENT_BODY_CAP_BYTES) {
        return errorResponse(c, 413, ErrorCodes.PAYLOAD_TOO_LARGE, "document body over 448KB cap");
      }
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return errorResponse(c, 400, ErrorCodes.INVALID_JSON, "invalid JSON body");
      }

      const result = await ingestDocument(body, deps);
      if (!result.ok) {
        const status = REJECTION_HTTP[result.rejection.code] as 409 | 413 | 422;
        return c.json(
          {
            error: result.rejection.message,
            code: result.rejection.code,
            field: result.rejection.field,
          },
          status,
        );
      }
      return c.json(result, result.duplicate ? 200 : 201);
    },
  );

  return routes;
}
