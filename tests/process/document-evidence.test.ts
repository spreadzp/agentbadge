/** SLICE-240-4 DocumentArtifact evidence adapters. */
import { describe, expect, it } from "vitest";
import { EvidenceRefWriteSchema } from "@agentbadge/econ-events";
import {
  DocumentArtifactSchema as ProcessContractsDocumentArtifactSchema,
  documentToEvidenceRef as contractsDocumentToEvidenceRef,
} from "../../../../packages/process-contracts/src/v1/document-artifact.ts";

import {
  documentToEconEvidenceRef,
  documentToEvidenceRef,
} from "../../src/server/lib/process/document/evidence";
import { documentArtifactHash } from "../../src/server/lib/process/document/canonical";
import { EvidenceRefSchema } from "../../src/server/lib/process-runtime/types";
import { documentArtifactFor, documentArtifactForKeccak, documentBytes, DOCUMENT_WALLET } from "./document-test-utils";

describe("document evidence adapters", () => {
  it("canonical EvidenceRef carries contentDigest, typed issuer, and server artifact URI", () => {
    const bytes = documentBytes("evidence-unit");
    const artifact = documentArtifactFor(bytes);
    const artifactHash = documentArtifactHash(artifact);
    const serverUri = `https://agentbadge.xyz/api/v1/artifacts/${artifactHash}`;
    const ref = documentToEvidenceRef(artifact, serverUri);

    expect(EvidenceRefSchema.safeParse(ref).success).toBe(true);
    expect(ref.type).toBe("document");
    expect(ref.hash).toBe(artifact.contentDigest.value);
    expect(ref.hash).not.toBe(artifactHash);
    expect(ref.issuer).toEqual(artifact.issuer);
    expect(ref.uri).toBe(serverUri);
    expect(ref.uri).not.toBe(artifact.uri);
  });


  it("mirror artifact and canonical projection conform to the real process-contracts implementation", () => {
    const artifact = documentArtifactFor(documentBytes("contracts-conformance"));
    const contractParsed = ProcessContractsDocumentArtifactSchema.safeParse(artifact);
    expect(contractParsed.success).toBe(true);

    const ours = documentToEvidenceRef(artifact);
    const theirs = contractsDocumentToEvidenceRef(artifact);
    expect(ours).toEqual(theirs);
  });

  it("defaults canonical EvidenceRef uri to the issuer-declared artifact uri", () => {
    const artifact = documentArtifactFor(documentBytes("evidence-default-uri"));
    expect(documentToEvidenceRef(artifact).uri).toBe(artifact.uri);
  });

  it("econ adapter is explicit and schema-valid for exactly one eip155 wallet/address issuer", () => {
    const bytes = documentBytes("evidence-econ");
    const artifact = documentArtifactForKeccak(bytes);
    const artifactHash = documentArtifactHash(artifact);
    const serverUri = `https://agentbadge.xyz/api/v1/artifacts/${artifactHash}`;
    const adapted = documentToEconEvidenceRef(artifact, serverUri);
    expect(adapted.supported).toBe(true);
    if (!adapted.supported) return;
    expect(EvidenceRefWriteSchema.safeParse(adapted.evidence).success).toBe(true);
    expect(adapted.evidence).toMatchObject({
      type: "document",
      hash: artifact.contentDigest.value,
      uri: serverUri,
      issuer: { address: DOCUMENT_WALLET, type: "org" },
    });
  });


  it("sha256 documents remain valid canonical artifacts but are explicit canonical-only for econ handoff writes", () => {
    const artifact = documentArtifactFor(documentBytes("evidence-sha256"));
    const adapted = documentToEconEvidenceRef(
      artifact,
      "https://agentbadge.xyz/api/v1/artifacts/0x0000000000000000000000000000000000000000000000000000000000000000",
    );
    expect(adapted.supported).toBe(false);
    if (!adapted.supported) {
      expect(adapted.reason).toContain("keccak256");
    }
  });

  it("econ adapter refuses SYSTEM and missing/ambiguous wallet identity instead of downgrading", () => {
    const artifact = documentArtifactForKeccak(documentBytes("evidence-negative"));
    const system = documentToEconEvidenceRef(
      { ...artifact, issuer: { ...artifact.issuer, type: "SYSTEM" } },
      "https://agentbadge.xyz/api/v1/artifacts/0x0000000000000000000000000000000000000000000000000000000000000000",
    );
    expect(system.supported).toBe(false);

    const noWallet = documentToEconEvidenceRef(
      {
        ...artifact,
        issuer: {
          ...artifact.issuer,
          externalReferences: [
            {
              namespace: "agentbadge:supply-chain",
              referenceType: "operator",
              value: "issuer-1",
            },
          ],
        },
      },
      "https://agentbadge.xyz/api/v1/artifacts/0x0000000000000000000000000000000000000000000000000000000000000000",
    );
    expect(noWallet.supported).toBe(false);

    const ambiguous = documentToEconEvidenceRef(
      {
        ...artifact,
        issuer: {
          ...artifact.issuer,
          externalReferences: [
            ...artifact.issuer.externalReferences,
            {
              namespace: "eip155:1",
              referenceType: "address",
              value: DOCUMENT_WALLET,
            },
          ],
        },
      },
      "https://agentbadge.xyz/api/v1/artifacts/0x0000000000000000000000000000000000000000000000000000000000000000",
    );
    expect(ambiguous.supported).toBe(false);
  });
});
