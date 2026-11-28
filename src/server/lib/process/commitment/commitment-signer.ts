/**
 * SLICE-237-3: commitment EIP-712 signature — the platform attestation
 * over the unsigned artifact (same EOA family as verdicts:
 * ARC_VERDICT_SIGNER_KEY seam, own typed domain "AgentBadgeCommitment").
 *
 * The signed message is a FLAT string mirror of the unsigned artifact:
 * every nested contract object rides as its canonicalJson, so the
 * message stays human-readable while still binding every artifact
 * field (an offline verifier reconstructs it identically).
 */
import { ethers } from "ethers";
import type { Hex } from "viem";
import { canonicalJson } from "../../eaas/verdict";
import type {
  StateTransitionCommitment,
  UnsignedCommitment,
} from "./artifact";

export const COMMITMENT_DOMAIN_NAME = "AgentBadgeCommitment";
export const COMMITMENT_DOMAIN_VERSION = "1";
/** Offchain verification like the verdict artifact — no onchain
 *  verifying contract; zero-address sentinel keeps the domain shape. */
const COMMITMENT_VERIFYING_CONTRACT =
  "0x0000000000000000000000000000000000000000";

const COMMITMENT_TYPE = [
  { name: "schema", type: "string" },
  { name: "commitmentId", type: "string" },
  { name: "subjectAssetRef", type: "string" },
  { name: "fromState", type: "string" },
  { name: "toState", type: "string" },
  { name: "causationEventRefs", type: "string" },
  { name: "relatedSettlementRefs", type: "string" },
  { name: "policyHash", type: "string" },
  { name: "evidenceRoot", type: "string" },
  { name: "verificationResult", type: "string" },
  { name: "verifierVersion", type: "string" },
];

export function buildCommitmentDomain(chainId: number) {
  return {
    name: COMMITMENT_DOMAIN_NAME,
    version: COMMITMENT_DOMAIN_VERSION,
    chainId,
    verifyingContract: COMMITMENT_VERIFYING_CONTRACT,
  };
}

function messageOf(u: UnsignedCommitment) {
  return {
    schema: u.schema,
    commitmentId: canonicalJson(u.commitmentId),
    subjectAssetRef: canonicalJson(u.subjectAssetRef),
    fromState: u.fromState,
    toState: u.toState,
    causationEventRefs: canonicalJson(u.causationEventRefs),
    relatedSettlementRefs: canonicalJson(u.relatedSettlementRefs ?? null),
    policyHash: canonicalJson(u.policyHash),
    evidenceRoot: canonicalJson(u.evidenceRoot),
    verificationResult: u.verificationResult,
    verifierVersion: u.verifierVersion,
  };
}

export interface CommitmentSigner {
  address: string;
  chainId: number;
  sign(unsigned: UnsignedCommitment): Promise<Hex>;
}

/** EIP-712 signer for the platform reputation key (NOT a new key —
 *  slice Landmine). */
export function createCommitmentSigner(
  privateKey: string,
  chainId: number,
): CommitmentSigner {
  const wallet = new ethers.Wallet(privateKey);
  const types = { CommitmentArtifact: COMMITMENT_TYPE };
  return {
    address: wallet.address,
    chainId,
    async sign(unsigned) {
      return (await wallet.signTypedData(
        buildCommitmentDomain(chainId),
        types,
        messageOf(unsigned),
      )) as Hex;
    },
  };
}

/** Offline verification — the artifact carries no chainId (immutable,
 *  chain-agnostic), so the verifier supplies the expected chain.
 *  Any tamper of a signed field → different digest → recovered ≠
 *  claimed. */
export function verifyCommitmentSignature(
  artifact: StateTransitionCommitment,
  signerAddress: string,
  chainId: number,
): boolean {
  try {
    const unsigned: UnsignedCommitment = {
      schema: artifact.schema,
      commitmentId: artifact.commitmentId,
      subjectAssetRef: artifact.subjectAssetRef,
      fromState: artifact.fromState,
      toState: artifact.toState,
      causationEventRefs: artifact.causationEventRefs,
      ...(artifact.relatedSettlementRefs !== undefined
        ? { relatedSettlementRefs: artifact.relatedSettlementRefs }
        : {}),
      policyHash: artifact.policyHash,
      evidenceRoot: artifact.evidenceRoot,
      verificationResult: artifact.verificationResult,
      verifierVersion: artifact.verifierVersion,
    };
    const recovered = ethers.verifyTypedData(
      buildCommitmentDomain(chainId),
      { CommitmentArtifact: COMMITMENT_TYPE },
      messageOf(unsigned),
      artifact.signature.value as Hex,
    );
    return recovered.toLowerCase() === signerAddress.toLowerCase();
  } catch {
    return false;
  }
}
