/** SLICE-240-4 document upload service tests — memory + PostgreSQL artifact parity. */
import { afterAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  InMemoryArtifactStore,
  type ArtifactStore,
  type Database,
} from "@agentbadge/database";

import {
  documentArtifactCanonicalJson,
  documentArtifactHash,
} from "../../src/server/lib/process/document/canonical";
import { ingestDocument } from "../../src/server/lib/process/document/ingest";
import {
  type DocumentArtifactInput,
  DOCUMENT_ERROR,
  DOCUMENT_MAX_BYTES,
} from "../../src/server/lib/process/document/types";
import {
  documentArtifactFor,
  documentBytes,
  documentUploadBody,
} from "./document-test-utils";

const HAS_PG = Boolean(process.env.DATABASE_URL);

function registerDocumentSuite(label: string, makeStore: () => ArtifactStore) {
  describe(label, () => {
    it("accepts exact bytes, stores canonical artifact+bytes atomically, and keeps digests distinct", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("accept");
      const artifact = documentArtifactFor(bytes);
      const result = await ingestDocument(documentUploadBody(artifact, bytes), { artifacts });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const artifactHash = documentArtifactHash(artifact);
      expect(result.artifactDigest).toBe(artifactHash);
      expect(result.contentDigest).toBe(artifact.contentDigest.value);
      expect(result.contentDigest).not.toBe(result.artifactDigest);
      expect(result.artifactUri).toContain(`/api/v1/artifacts/${artifactHash}`);
      const stored = await artifacts.getArtifact(artifactHash);
      expect(stored?.canonicalJson).toBe(documentArtifactCanonicalJson(artifact));
      expect(stored?.bytes).toEqual(bytes);
      expect(JSON.parse(stored?.canonicalJson ?? "{}")).toEqual(artifact);
    });


    it("accepts the exact 256KB raw-byte boundary", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("exact-cap", DOCUMENT_MAX_BYTES);
      const artifact = documentArtifactFor(bytes);
      const result = await ingestDocument(documentUploadBody(artifact, bytes), { artifacts });
      expect(result).toMatchObject({ ok: true, bytes: DOCUMENT_MAX_BYTES });
    });

    it("duplicate upload is idempotent and byte attachment is explicit", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("duplicate");
      const artifact = documentArtifactFor(bytes);
      const body = documentUploadBody(artifact, bytes);
      const first = await ingestDocument(body, { artifacts });
      expect(first).toMatchObject({ ok: true, duplicate: false, bytesAttached: false });

      const replay = await ingestDocument(body, { artifacts });
      expect(replay).toMatchObject({ ok: true, duplicate: true, bytesAttached: false });

      const metadataOnly = documentArtifactFor(documentBytes("attach"));
      const hash = documentArtifactHash(metadataOnly);
      await artifacts.putArtifact({
        digest: hash,
        kind: "document-artifact/1",
        canonicalJson: documentArtifactCanonicalJson(metadataOnly),
      });
      const attachBytes = documentBytes("attach");
      const attached = await ingestDocument(
        documentUploadBody(metadataOnly, attachBytes),
        { artifacts },
      );
      expect(attached).toMatchObject({ ok: true, duplicate: false, bytesAttached: true });
    });

    it("rejects digest mismatch, unsupported algorithm, malformed/non-canonical base64, and cap overflow", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("negative");
      const artifact = documentArtifactFor(bytes);

      const mismatch = await ingestDocument(
        documentUploadBody(
          { ...artifact, contentDigest: { algorithm: "sha256", value: `0x${"0".repeat(64)}` } },
          bytes,
        ),
        { artifacts },
      );
      expect(mismatch).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.DIGEST_MISMATCH, field: "artifact.contentDigest.value" },
      });

      const unsupported = await ingestDocument(
        documentUploadBody(
          { ...artifact, contentDigest: { algorithm: "sha512", value: artifact.contentDigest.value } },
          bytes,
        ),
        { artifacts },
      );
      expect(unsupported).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.DIGEST_ALGORITHM_UNSUPPORTED },
      });

      const malformed = await ingestDocument(
        { artifact, bytesBase64: "not canonical!" },
        { artifacts },
      );
      expect(malformed).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.BASE64_INVALID },
      });

      // Non-zero padding bits are an alternate encoding of one zero byte.
      const nonCanonical = await ingestDocument(
        { artifact: documentArtifactFor(new Uint8Array(1)), bytesBase64: "AB==" },
        { artifacts },
      );
      expect(nonCanonical).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.BASE64_INVALID },
      });

      const tooLargeBase64 = Buffer.alloc(DOCUMENT_MAX_BYTES + 1, 1).toString("base64");
      const tooLarge = await ingestDocument(
        { artifact, bytesBase64: tooLargeBase64 },
        { artifacts },
      );
      expect(tooLarge).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.BYTES_TOO_LARGE },
      });
    });


    it("supports keccak256 content digests and rejects pre-existing conflicting artifact content", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("keccak");
      const artifact = documentArtifactFor(bytes);
      const digestValue = await import("viem").then(({ keccak256 }) => keccak256(bytes));
      const keccakArtifact = {
        ...artifact,
        contentDigest: { algorithm: "keccak256", value: digestValue },
      };
      const accepted = await ingestDocument(documentUploadBody(keccakArtifact, bytes), { artifacts });
      expect(accepted).toMatchObject({ ok: true, contentDigest: digestValue });

      const conflictArtifact = documentArtifactFor(documentBytes("conflict"));
      const conflictHash = documentArtifactHash(conflictArtifact);
      await artifacts.putArtifact({
        digest: conflictHash,
        kind: "measurement-observation/1",
        canonicalJson: '{"foreign":true}',
      });
      const conflict = await ingestDocument(
        documentUploadBody(conflictArtifact, documentBytes("conflict")),
        { artifacts },
      );
      expect(conflict).toMatchObject({
        ok: false,
        rejection: { code: DOCUMENT_ERROR.ARTIFACT_CONFLICT },
      });
    });

    it("rejects strict schema deviations and control/lone-surrogate strings without a 500", async () => {
      const artifacts = makeStore();
      const bytes = documentBytes("schema");
      const artifact = documentArtifactFor(bytes);
      const extra = await ingestDocument(
        { artifact: { ...artifact, unexpected: true }, bytesBase64: Buffer.from(bytes).toString("base64") },
        { artifacts },
      );
      expect(extra).toMatchObject({ ok: false, rejection: { code: DOCUMENT_ERROR.SCHEMA_INVALID } });

      const surrogate = JSON.parse(JSON.stringify(artifact)) as DocumentArtifactInput;
      surrogate.documentType = "supply-chain.packing-list";
      surrogate.issuer.externalReferences[0]!.value = "0x00000000000000000000000000000000000000d0";
      const controlArtifact = {
        ...artifact,
        issuer: {
          ...artifact.issuer,
          externalReferences: [
            { ...artifact.issuer.externalReferences[0]!, value: `${artifact.issuer.externalReferences[0]!.value}\n` },
          ],
        },
      };
      const control = await ingestDocument(documentUploadBody(controlArtifact, bytes), { artifacts });
      expect(control).toMatchObject({ ok: false, rejection: { code: DOCUMENT_ERROR.SCHEMA_INVALID } });
      expect(surrogate.documentType).toBe("supply-chain.packing-list");

      const loneSurrogateArtifact = {
        ...artifact,
        signature: { scheme: `eip191${String.fromCharCode(0xd800)}`, value: "0x12" },
      };
      const lone = await ingestDocument(documentUploadBody(loneSurrogateArtifact, bytes), { artifacts });
      expect(lone).toMatchObject({ ok: false, rejection: { code: DOCUMENT_ERROR.SCHEMA_INVALID } });
    });
  });
}

registerDocumentSuite("in-memory document upload", () => new InMemoryArtifactStore());

describe.skipIf(!HAS_PG)("PostgreSQL document upload", () => {
  let database: Database | undefined;
  afterAll(async () => {
    await database?.close();
    database = undefined;
  });
  registerDocumentSuite("postgres document upload", () => {
    database ??= createDatabase({ enabled: true, url: process.env.DATABASE_URL });
    return database.artifacts;
  });
});
