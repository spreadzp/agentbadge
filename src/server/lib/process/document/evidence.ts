/**
 * SLICE-240-4: DocumentArtifact → evidence references.
 *
 * Canonical process EvidenceRef keeps the typed issuer ActorRef and the
 * CONTENT digest (not artifactHash). The artifact URI is a retrieval hint:
 * callers should pass the server-hosted artifact URL for uploaded bytes; the
 * original artifact.uri remains issuer-declared metadata inside the artifact.
 */
import {
  EvidenceRefWriteSchema,
  type EvidenceRefWrite,
} from "@agentbadge/econ-events";

import { EvidenceRefSchema, type EvidenceRef } from "../../process-runtime/types";
import { normalizedDocumentDigest } from "./canonical";
import type { DocumentArtifactInput } from "./types";

/** Mirror of process-contracts documentToEvidenceRef, with optional server URI. */
export function documentToEvidenceRef(
  artifact: DocumentArtifactInput,
  serverArtifactUri?: string,
): EvidenceRef {
  const candidate = {
    type: "document",
    hash: normalizedDocumentDigest(artifact.contentDigest.value),
    issuer: artifact.issuer,
    ...(serverArtifactUri !== undefined
      ? { uri: serverArtifactUri }
      : { uri: artifact.uri }),
  };
  const parsed = EvidenceRefSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `document EvidenceRef mirror mismatch: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}

const ECON_ISSUER_TYPE: Partial<
  Record<DocumentArtifactInput["issuer"]["type"], EvidenceRefWrite["issuer"]["type"]>
> = {
  HUMAN: "human",
  ORGANIZATION: "org",
  AI_AGENT: "agent",
  DEVICE: "device",
  SERVICE: "service",
};

export type DocumentEconEvidenceResult =
  | { supported: true; evidence: EvidenceRefWrite }
  | { supported: false; reason: string };

/** Explicit adapter into the econ-events write shape. No silent downgrade:
 *  exactly one eip155 wallet/address reference is required and SYSTEM has no
 *  honest econ issuer enum equivalent. The canonical EvidenceRef above remains
 *  the process-contracts representation. */
export function documentToEconEvidenceRef(
  artifact: DocumentArtifactInput,
  serverArtifactUri: string,
): DocumentEconEvidenceResult {
  // EPIC-237 evidence-byte verification is algorithmless and currently uses
  // keccak256. A sha256 DocumentArtifact is a perfectly valid stored/canonical
  // artifact, but placing its sha256 content digest into that write path would
  // guarantee a false EVIDENCE_MISMATCH later. Keep the support matrix explicit.
  if (artifact.contentDigest.algorithm !== "keccak256") {
    return {
      supported: false,
      reason:
        "econ handoff evidence currently supports only keccak256 document content digests",
    };
  }
  const issuerType = ECON_ISSUER_TYPE[artifact.issuer.type];
  if (!issuerType) {
    return {
      supported: false,
      reason: `issuer type ${artifact.issuer.type} has no explicit econ evidence equivalent`,
    };
  }
  const walletRefs = artifact.issuer.externalReferences.filter(
    (ref) =>
      /^eip155:\d+$/.test(ref.namespace) &&
      (ref.referenceType === "wallet" || ref.referenceType === "address") &&
      /^0x[0-9a-fA-F]{40}$/.test(ref.value),
  );
  if (walletRefs.length !== 1) {
    return {
      supported: false,
      reason:
        "econ evidence requires exactly one eip155 wallet/address issuer reference",
    };
  }
  const parsed = EvidenceRefWriteSchema.safeParse({
    type: "document",
    hash: normalizedDocumentDigest(artifact.contentDigest.value),
    issuer: {
      address: walletRefs[0]!.value,
      type: issuerType,
    },
    uri: serverArtifactUri,
  });
  if (!parsed.success) {
    return {
      supported: false,
      reason: `econ evidence schema rejected adapter output: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    };
  }
  return { supported: true, evidence: parsed.data };
}
