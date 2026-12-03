/** SLICE-240-4 HTTP route tests — auth, caps, error shape, artifact byte download. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import { Hono } from "hono";
import {
  InMemoryArtifactStore,
  InMemoryAssetStore,
  InMemoryMeasurementIngestStore,
} from "@agentbadge/database";

import {
  configureAgentAuthForTesting,
  resetAgentAuthForTesting,
} from "../../src/server/middleware/agent-auth";
import { securityHeaders } from "../../src/server/middleware/security-headers";
import {
  documentArtifactCanonicalJson,
  documentArtifactHash,
} from "../../src/server/lib/process/document/canonical";
import { DOCUMENT_ERROR, DOCUMENT_MAX_BYTES } from "../../src/server/lib/process/document/types";
import { createDocumentRoutes, DOCUMENT_BODY_CAP_BYTES } from "../../src/server/routes/documents/documents-api";
import { createMeasurementRoutes } from "../../src/server/routes/measurements/measurements-api";
import { measurementDevice, signedTransportHeaders } from "./measurement-test-utils";
import {
  documentArtifactFor,
  documentBytes,
  documentUploadBody,
} from "./document-test-utils";

function harness(label: string) {
  const artifacts = new InMemoryArtifactStore();
  const app = new Hono();
  app.route("/", createMeasurementRoutes({
    artifacts,
    ingest: {
      artifacts,
      measurementIngests: new InMemoryMeasurementIngestStore(),
      assets: new InMemoryAssetStore(),
      registry: [],
      tenant: `tenant-doc-route-${label}`,
    },
  }));
  app.route("/", createDocumentRoutes({ artifacts }));
  return { app, artifacts };
}

async function postDocument(
  app: Hono,
  body: string,
  account = measurementDevice,
) {
  const headers = await signedTransportHeaders(account, "POST", "/api/v1/documents", body);
  return app.request("/api/v1/documents", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  });
}

describe("document upload HTTP API", () => {
  beforeEach(() => {
    configureAgentAuthForTesting({
      verifier: (wallet, message, signature) =>
        verifyMessage({
          address: wallet as `0x${string}`,
          message,
          signature: signature as `0x${string}`,
        }),
    });
  });
  afterEach(() => resetAgentAuthForTesting());

  it("valid upload → 201, replay → 200, artifact metadata and bytes are byte-exact", async () => {
    const h = harness("happy");
    const bytes = documentBytes("route-happy");
    const artifact = documentArtifactFor(bytes);
    const body = JSON.stringify(documentUploadBody(artifact, bytes));
    const res = await postDocument(h.app, body);
    expect(res.status).toBe(201);
    const accepted = (await res.json()) as {
      duplicate: boolean;
      artifactDigest: string;
      contentDigest: string;
      artifactUri: string;
    };
    expect(accepted).toMatchObject({
      duplicate: false,
      artifactDigest: documentArtifactHash(artifact),
      contentDigest: artifact.contentDigest.value,
    });
    expect(accepted.artifactDigest).not.toBe(accepted.contentDigest);

    const replay = await postDocument(h.app, body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).duplicate).toBe(true);

    const meta = await h.app.request(`/api/v1/artifacts/${accepted.artifactDigest}`);
    expect(meta.status).toBe(200);
    expect(meta.headers.get("x-artifact-bytes")).toBe("true");
    expect(meta.headers.get("x-document-content-digest")).toBe(artifact.contentDigest.value);
    expect(meta.headers.get("x-document-content-type")).toBe("application/pdf");
    expect(meta.headers.get("x-document-bytes-url")).toBe(
      `/api/v1/artifacts/${accepted.artifactDigest}/bytes`,
    );
    expect(await meta.text()).toBe(documentArtifactCanonicalJson(artifact));

    const download = await h.app.request(`/api/v1/artifacts/${accepted.artifactDigest}/bytes`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  });

  it("artifact bytes keep sandbox CSP when mounted behind production security headers", async () => {
    const inner = harness("csp-precedence");
    const app = new Hono();
    app.use(securityHeaders());
    app.route("/", inner.app);

    const bytes = documentBytes("route-csp-html");
    const artifact = documentArtifactFor(bytes, { mimeType: "text/html" });
    const res = await postDocument(app, JSON.stringify(documentUploadBody(artifact, bytes)));
    expect(res.status).toBe(201);
    const accepted = (await res.json()) as { artifactDigest: string };

    const download = await app.request(`/api/v1/artifacts/${accepted.artifactDigest}/bytes`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("text/html");
    expect(download.headers.get("content-security-policy")).toBe("sandbox");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("missing transport auth → 401 before artifact validation", async () => {
    const h = harness("auth");
    const res = await h.app.request("/api/v1/documents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("malformed JSON and digest mismatch return stable non-500 shapes", async () => {
    const h = harness("bad-input");
    const badJson = await postDocument(h.app, "{not-json");
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).code).toBe("INVALID_JSON");

    const bytes = documentBytes("route-mismatch");
    const artifact = documentArtifactFor(bytes);
    const mismatchBody = JSON.stringify(documentUploadBody(
      { ...artifact, contentDigest: { algorithm: "sha256", value: `0x${"0".repeat(64)}` } },
      bytes,
    ));
    const mismatch = await postDocument(h.app, mismatchBody);
    expect(mismatch.status).toBe(422);
    expect((await mismatch.json()).code).toBe(DOCUMENT_ERROR.DIGEST_MISMATCH);
  });

  it("streaming over-cap body → 413 before auth; raw-byte cap is enforced as stable 413", async () => {
    const h = harness("cap");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(" ".repeat(DOCUMENT_BODY_CAP_BYTES + 1)));
        controller.close();
      },
    });
    const streaming = await h.app.request("/api/v1/documents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      ...({ duplex: "half" } as { duplex: "half" }),
    });
    expect(streaming.status).toBe(413);

    const tooLarge = Buffer.alloc(DOCUMENT_MAX_BYTES + 1, 2).toString("base64");
    const bytes = documentBytes("route-cap");
    const artifact = documentArtifactFor(bytes);
    const body = JSON.stringify({ artifact, bytesBase64: tooLarge });
    // The raw JSON form of a >256KB payload is still below the 384KB transport cap.
    expect(Buffer.byteLength(body)).toBeLessThan(DOCUMENT_BODY_CAP_BYTES);
    const res = await postDocument(h.app, body);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe(DOCUMENT_ERROR.BYTES_TOO_LARGE);
  });


  it("upload endpoint is rate-limited before repeated large-body storage abuse", async () => {
    const h = harness("rate-limit");
    const bytes = documentBytes("route-rate-limit");
    const artifact = documentArtifactFor(bytes);
    const body = JSON.stringify(documentUploadBody(artifact, bytes));
    let lastStatus = 0;
    for (let i = 0; i < 13; i += 1) {
      const res = await postDocument(h.app, body);
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });

  it("bytes download is 404 for metadata-only artifacts and 400 for malformed digest", async () => {
    const h = harness("download-negative");
    const artifact = documentArtifactFor(documentBytes("metadata-only"));
    const digest = documentArtifactHash(artifact);
    await h.artifacts.putArtifact({
      digest,
      kind: "document-artifact/1",
      canonicalJson: documentArtifactCanonicalJson(artifact),
    });
    const missing = await h.app.request(`/api/v1/artifacts/${digest}/bytes`);
    expect(missing.status).toBe(404);
    const malformed = await h.app.request("/api/v1/artifacts/not-a-digest/bytes");
    expect(malformed.status).toBe(400);
  });
});
