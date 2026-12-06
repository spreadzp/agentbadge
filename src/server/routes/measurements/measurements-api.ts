/**
 * SLICE-240-1 (D-240-Q9/Q17): measurement ingest HTTP surface.
 *
 *  POST /api/v1/measurements     — signed device observation ingest
 *  GET  /api/v1/artifacts/:digest — generic content-addressed artifact read
 *
 * Transport authentication (X-Wallet/X-Sig/X-Timestamp/X-Nonce, v2
 * challenge) happens in requireWalletSig BEFORE artifact validation —
 * but transport auth never replaces observation signature binding: the
 * service re-binds HTTP wallet + observation signer + registry address
 * (D-240-Q1/Q15). Domain rejections answer 422 with the stable
 * measurement code in `code` — never a generic 500.
 */
import { createHash } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { describeRoute } from "hono-openapi";

import { errorResponse } from "../../lib/error-response";
import { ErrorCodes } from "../../lib/error-codes";
import { requireWalletSig, type AgentAuthVariables } from "../../middleware/agent-auth";
import { createRateLimiter, type RateLimitStore } from "../../middleware/rate-limit";
import type { ArtifactStore } from "@agentbadge/database";
import type {
  MeasurementIngestDeps,
} from "../../lib/process/measurement/ingest";
import { ingestMeasurement } from "../../lib/process/measurement/ingest";
import { MEASUREMENT_ERROR, type MeasurementErrorCode } from "../../lib/process/measurement/types";
import { parseStoredDocumentArtifact } from "../../lib/process/document/ingest";
import { normalizedDocumentDigest } from "../../lib/process/document/canonical";

/** Measurement bodies are small — a signed observation is ~1-2KB; 64KB is
 *  generous headroom, not a streaming contract (D-240-Q17 payload cap). */
export const MEASUREMENT_BODY_CAP_BYTES = 64 * 1024;
/** First-line abuse control for rejection-audit write amplification. Legitimate
 *  v1 device telemetry is low-rate; distributed sybil traffic remains a
 *  production-hardening limitation documented in EPIC-240. */
export const MEASUREMENT_RATE_LIMIT_PER_MINUTE = 12;

const MEASUREMENT_REQUEST_EXAMPLE = {
  schema: "measurement-observation/1",
  subjectAssetRef: {
    assetType: "physical.batch",
    domain: "supply-chain",
    externalReferences: [
      {
        namespace: "agentbadge:supply-chain",
        referenceType: "batch",
        value: "batch-A-0042",
      },
    ],
  },
  deviceRef: {
    type: "DEVICE",
    externalReferences: [
      {
        namespace: "eip155:5042002",
        referenceType: "address",
        value: "0x0000000000000000000000000000000000000001",
      },
      {
        namespace: "agentbadge:supply-chain",
        referenceType: "serial",
        value: "temp-sensor-SN117",
      },
    ],
  },
  property: "temperature",
  value: "-2.500",
  unit: "Cel",
  observedAt: "2026-12-02T14:30:00.000Z",
  sequenceNumber: 1,
  signature: {
    scheme: "eip191",
    value: "0x…personal_sign over JCS(unsigned observation)…",
  },
  trustLevel: "DECLARED",
};

const MEASUREMENT_ACCEPTED_EXAMPLE = {
  ok: true,
  duplicate: false,
  ingestId: "mi_3c9f…",
  artifactDigest: "0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  sequenceNumber: 1,
  declaredTrustLevel: "DECLARED",
  assessedTrustLevel: "SIGNED_DEVICE",
  observedAt: "2026-12-02T14:30:00.000Z",
  receivedAt: "2026-12-02T14:30:01.120Z",
};

const REJECTION_HTTP: Record<MeasurementErrorCode, number> = {
  [MEASUREMENT_ERROR.SCHEMA_INVALID]: 422,
  [MEASUREMENT_ERROR.SIGNATURE_INVALID]: 422,
  [MEASUREMENT_ERROR.DEVICE_NOT_REGISTERED]: 422,
  [MEASUREMENT_ERROR.DEVICE_SIGNER_MISMATCH]: 422,
  [MEASUREMENT_ERROR.INVALID_TEMPORAL_CLAIM]: 422,
  [MEASUREMENT_ERROR.UNKNOWN_ASSET_REF]: 422,
  [MEASUREMENT_ERROR.SEQUENCE_GAP]: 409,
  [MEASUREMENT_ERROR.PREVHASH_MISMATCH]: 422,
  [MEASUREMENT_ERROR.ARTIFACT_CONFLICT]: 409,
  [MEASUREMENT_ERROR.INGEST_CONFLICT]: 409,
};

export interface MeasurementRoutesDeps {
  ingest: Omit<MeasurementIngestDeps, "tenant"> & { tenant?: string };
  artifacts: ArtifactStore;
  rateLimitStore?: RateLimitStore;
}

export function createMeasurementRoutes(
  deps: MeasurementRoutesDeps,
): Hono<{ Variables: AgentAuthVariables }> {
  const routes = new Hono<{ Variables: AgentAuthVariables }>();

  routes.post(
    "/api/v1/measurements",
    describeRoute({
      description:
        "Ingest a signed MeasurementObservation as an immutable typed artifact. " +
        "Transport: X-Wallet/X-Sig/X-Timestamp/X-Nonce v2 wallet signature. " +
        "The observation carries its own EIP-191 signature over JCS(unsigned observation); " +
        "device key binding is enforced against the version-controlled registry. " +
        "Domain rejections answer with stable MEASUREMENT_* / DEVICE_* codes.",
      requestBody: {
        required: true,
        content: { "application/json": { example: MEASUREMENT_REQUEST_EXAMPLE } },
      },
      responses: {
        201: {
          description: "Accepted — artifactHash + ingest metadata (receivedAt assigned by server)",
          content: { "application/json": { example: MEASUREMENT_ACCEPTED_EXAMPLE } },
        },
        200: {
          description: "Idempotent duplicate — artifact digest already accepted",
          content: { "application/json": { example: { ...MEASUREMENT_ACCEPTED_EXAMPLE, duplicate: true } } },
        },
        400: { description: "Malformed JSON body" },
        401: { description: "Transport wallet signature missing/invalid" },
        409: { description: "Sequence gap or artifact/ingest conflict (stable code in body)" },
        413: { description: "Body over the 64KB measurement cap" },
        422: { description: "Domain rejection — stable MEASUREMENT_* / DEVICE_* code in body" },
        429: { description: "Rate limited — retry after the window resets" },
      },
    }),
    // Storage/CPU abuse guard: cap request rate before signature recovery,
    // canonicalization and rejection-audit writes. IP+route is only first-line
    // protection, matching the document-upload threat model.
    createRateLimiter({
      max: MEASUREMENT_RATE_LIMIT_PER_MINUTE,
      keyBy: "ip+route",
      ...(deps.rateLimitStore ? { store: deps.rateLimitStore } : {}),
    }),
    // Byte-based streaming cap must run BEFORE wallet auth: auth hashes the
    // raw body, so a cap inside the handler would be dead memory protection.
    bodyLimit({
      maxSize: MEASUREMENT_BODY_CAP_BYTES,
      onError: (c) => errorResponse(c, 413, ErrorCodes.PAYLOAD_TOO_LARGE, "measurement body over 64KB cap"),
    }),
    requireWalletSig(),
    async (c) => {
      let rawText: string;
      try {
        rawText = await c.req.text();
      } catch {
        return errorResponse(c, 400, ErrorCodes.INVALID_JSON, "unreadable request body");
      }
      if (Buffer.byteLength(rawText, "utf8") > MEASUREMENT_BODY_CAP_BYTES) {
        return errorResponse(c, 413, ErrorCodes.PAYLOAD_TOO_LARGE, "measurement body over 64KB cap");
      }
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return errorResponse(c, 400, ErrorCodes.INVALID_JSON, "invalid JSON body");
      }

      const result = await ingestMeasurement(
        body,
        {
          httpWallet: c.get("agentWallet"),
          rawBodySha256: createHash("sha256").update(rawText, "utf8").digest("hex"),
          rawBodyBytes: Buffer.byteLength(rawText, "utf8"),
        },
        deps.ingest,
      );
      if (!result.ok) {
        const status = REJECTION_HTTP[result.rejection.code] as 409 | 422;
        return c.json(
          {
            error: result.rejection.message,
            code: result.rejection.code,
            field: result.rejection.field,
            expectedSequence: result.rejection.expectedSequence,
          },
          status,
        );
      }
      return c.json(result, result.duplicate ? 200 : 201);
    },
  );

  routes.get(
    "/api/v1/artifacts/:digest",
    describeRoute({
      description:
        "Content-addressed artifact read — returns the canonical JSON text of the artifact " +
        "exactly as hashed (digest source of truth). Digest is lowercase-normalized 0x+64hex.",
      responses: {
        200: { description: "Canonical artifact JSON" },
        400: { description: "Malformed digest" },
        404: { description: "No artifact with this digest" },
      },
    }),
    async (c) => {
      const digest = c.req.param("digest").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(digest)) {
        return errorResponse(c, 400, ErrorCodes.INVALID_INPUT, "digest must be 0x + 64 hex chars");
      }
      const artifact = await deps.artifacts.getArtifact(digest);
      if (!artifact) {
        return errorResponse(c, 404, ErrorCodes.RESOURCE_NOT_FOUND, "artifact not found");
      }
      const document = artifact.kind === "document-artifact/1"
        ? parseStoredDocumentArtifact(artifact.canonicalJson)
        : null;
      return new Response(artifact.canonicalJson, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-artifact-kind": artifact.kind,
          "x-artifact-digest": artifact.digest,
          "x-artifact-bytes": artifact.bytes === null ? "false" : "true",
          ...(document
            ? {
                "x-document-content-digest": normalizedDocumentDigest(document.contentDigest.value),
                "x-document-content-type": document.mimeType,
                ...(artifact.bytes !== null
                  ? { "x-document-bytes-url": `/api/v1/artifacts/${artifact.digest}/bytes` }
                  : {}),
              }
            : {}),
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    },
  );

  routes.get(
    "/api/v1/artifacts/:digest/bytes",
    describeRoute({
      description:
        "Byte-exact evidence download for artifacts that carry optional bytes. " +
        "For DocumentArtifact uploads the response content type is the declared mimeType " +
        "and x-document-content-digest is the recomputed-at-upload content digest. " +
        "This is byte availability/integrity plumbing, not a semantic truth claim.",
      responses: {
        200: { description: "Exact stored bytes" },
        400: { description: "Malformed digest" },
        404: { description: "No artifact or no bytes with this digest" },
      },
    }),
    async (c) => {
      const digest = c.req.param("digest").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(digest)) {
        return errorResponse(c, 400, ErrorCodes.INVALID_INPUT, "digest must be 0x + 64 hex chars");
      }
      const artifact = await deps.artifacts.getArtifact(digest);
      if (!artifact || artifact.bytes === null) {
        return errorResponse(c, 404, ErrorCodes.RESOURCE_NOT_FOUND, "artifact bytes not found");
      }
      const document = artifact.kind === "document-artifact/1"
        ? parseStoredDocumentArtifact(artifact.canonicalJson)
        : null;
      return new Response(Buffer.from(artifact.bytes), {
        status: 200,
        headers: {
          "content-type": document?.mimeType ?? "application/octet-stream",
          "content-length": String(artifact.bytes.byteLength),
          "x-artifact-kind": artifact.kind,
          "x-artifact-digest": artifact.digest,
          ...(document
            ? { "x-document-content-digest": normalizedDocumentDigest(document.contentDigest.value) }
            : {}),
          // Evidence bytes are attacker-controlled content. Preserve the declared
          // media type for correct retrieval semantics, but never let it execute
          // as same-origin active content.
          "content-security-policy": "sandbox",
          "x-content-type-options": "nosniff",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    },
  );

  return routes;
}
