/**
 * SLICE-237-3: StateTransitionCommitment creation — an ACCEPTED
 * candidate becomes the immutable artifact (D-235-18, D-235-28).
 * REJECTED candidates never reach the store — the union input is
 * guarded so a REJECTED result structurally cannot produce one.
 *
 *   unsigned artifact → EIP-712 sign (commitment-signer.ts, platform
 *   key, own domain) → artifactHash = keccak256(canonical artifact
 *   incl. signature) → idempotent put by commitmentId
 *
 * commitmentId.value = the D-237-Q5 dedup key — sha256 over
 * canonicalJson({subjectAssetRef, fromState, toState,
 * causationEventRefs}): «один переход = один commitment» — a
 * re-materialized / re-verified transition hits the same id and the
 * SAME content hash (determinism AC; the artifact carries no
 * timestamp by design — immutability means byte-identical).
 *
 * Immutability (slice AC): the artifact has no update path — the
 * store's only write is an idempotent put; anchoring state never
 * enters the cryptographic fact (contract rejects anchorStatus).
 * Zod-first contract-MIRROR — server does NOT link
 * @agentbadge/process-contracts (D-235-12).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { keccak256, toBytes, type Hex } from "viem";
import { canonicalJson } from "../../eaas/verdict";
import {
  CandidateAssetRefSchema,
  ExternalReferenceSchema,
  SpecEventRefSchema,
  type TransitionCandidate,
} from "./candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  DigestDescriptorSchema,
  portableDigest,
} from "./digests";
import {
  VERIFIER_VERSION,
  type VerificationRejection,
  type VerificationResult,
} from "./verification-types";
import type { CommitmentSigner } from "./commitment-signer";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/;
const STATE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const HEX_RE = /^(0x)?[0-9a-fA-F]+$/;

export const STATE_TRANSITION_COMMITMENT_SCHEMA_ID =
  "state-transition-commitment/1";

/** Mirror of CommitmentIdSchema — pinned namespaced ref, never a uuid. */
export const CommitmentIdSchema = ExternalReferenceSchema.superRefine(
  (r, ctx) => {
    if (
      r.namespace !== "agentbadge:commitment" ||
      r.referenceType !== "id"
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          'commitmentId must be {namespace:"agentbadge:commitment", referenceType:"id"}',
      });
    }
  },
);

export const ArtifactHashSchema = z
  .object({
    algorithm: z.literal("KECCAK-256"),
    value: z.string().regex(HEX_RE),
  })
  .strict();

export const CommitmentSignatureSchema = z
  .object({
    scheme: z.string().min(1).max(64),
    value: z.string().min(1).max(1024).regex(HEX_RE),
  })
  .strict();

/** Mirror of StateTransitionCommitmentSchema (process-contracts 235-8):
 *  strict, separators pinned, fromState ≠ toState. */
export const StateTransitionCommitmentSchema = z
  .object({
    schema: z.literal(STATE_TRANSITION_COMMITMENT_SCHEMA_ID),
    commitmentId: CommitmentIdSchema,
    subjectAssetRef: CandidateAssetRefSchema,
    fromState: z.string().min(3).max(128).regex(STATE_RE),
    toState: z.string().min(3).max(128).regex(STATE_RE),
    causationEventRefs: z.array(SpecEventRefSchema).min(1).max(64),
    relatedSettlementRefs: z.array(SpecEventRefSchema).max(64).optional(),
    policyHash: DigestDescriptorSchema,
    evidenceRoot: DigestDescriptorSchema,
    verificationResult: z.literal("ACCEPTED"),
    verifierVersion: z.string().min(5).max(64).regex(SEMVER_RE),
    artifactHash: ArtifactHashSchema,
    signature: CommitmentSignatureSchema,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.policyHash.domainSeparator !== DIGEST_DOMAIN_SEPARATORS.POLICY) {
      ctx.addIssue({
        code: "custom",
        path: ["policyHash", "domainSeparator"],
        message: `policyHash must use separator "${DIGEST_DOMAIN_SEPARATORS.POLICY}"`,
      });
    }
    if (
      v.evidenceRoot.domainSeparator !==
      DIGEST_DOMAIN_SEPARATORS.EVIDENCE_ROOT
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["evidenceRoot", "domainSeparator"],
        message: `evidenceRoot must use separator "${DIGEST_DOMAIN_SEPARATORS.EVIDENCE_ROOT}"`,
      });
    }
    if (v.fromState === v.toState) {
      ctx.addIssue({
        code: "custom",
        path: ["toState"],
        message: "fromState and toState must differ",
      });
    }
  });
export type StateTransitionCommitment = z.infer<
  typeof StateTransitionCommitmentSchema
>;
/** Everything covered by the signature — the artifact minus
 *  signature + artifactHash (which derives from both). */
export type UnsignedCommitment = Omit<
  StateTransitionCommitment,
  "signature" | "artifactHash"
>;

/**
 * D-237-Q5 dedup key → commitmentId.value: sha256 of the canonical
 * tuple {subjectAssetRef, fromState, toState, causationEventRefs}.
 */
export function commitmentKeyOf(candidate: TransitionCandidate): string {
  return (
    "0x" +
    createHash("sha256")
      .update(
        canonicalJson({
          subjectAssetRef: candidate.subjectAssetRef,
          fromState: candidate.fromState,
          toState: candidate.toState,
          causationEventRefs: candidate.causationEventRefs,
        }),
        "utf8",
      )
      .digest("hex")
  );
}

/** evidenceRoot — sha256(JCS(sorted UNIQUE evidence hashes)) under the
 *  `agentbadge.evidence-root` separator. Hashes-of-hashes only —
 *  never document bytes (Landmine). Empty evidence → root of []. */
export function evidenceRootOf(candidate: TransitionCandidate) {
  const hashes = [
    ...new Set(candidate.evidenceRefs.map((r) => r.hash.toLowerCase())),
  ].sort();
  return portableDigest(DIGEST_DOMAIN_SEPARATORS.EVIDENCE_ROOT, hashes);
}

/** keccak256(canonical artifact JSON incl. signature) — the EaaS
 *  anchor convention (eaas/anchor.ts artifactHashOf); the hash field
 *  itself is excluded from its own input. */
export function artifactHashOf(
  artifact: UnsignedCommitment & {
    signature: { scheme: string; value: string };
  },
): Hex {
  return keccak256(toBytes(canonicalJson(artifact)));
}

/* ------------------------------- creation -------------------------------- */

/** Narrow store surface — the real impl lives in store.ts (json file,
 *  verdict-store pattern). put is idempotent on commitmentId. */
export interface CommitmentStorePort {
  get(
    commitmentId: string,
  ): { artifact: StateTransitionCommitment } | undefined;
  put(stored: {
    artifact: StateTransitionCommitment;
    storedAt: string;
  }): void;
}

export interface CreateCommitmentDeps {
  signer: CommitmentSigner;
  store: CommitmentStorePort;
  /** 237-5 outbox seam — invoked synchronously right after the artifact
   *  put when created (D-237-Q2: anchor job "одной транзакцией" with
   *  commitment creation; for file stores the synchronous call IS the
   *  transaction boundary). Dedup hits do not re-enqueue. */
  anchors?: { enqueue(artifact: StateTransitionCommitment): void };
}

export type CreateCommitmentResult =
  | {
      ok: true;
      artifact: StateTransitionCommitment;
      /** false → dedup hit: the stored artifact returned, no new write
       *  (D-237-Q5 — re-verify of the same transition is idempotent). */
      created: boolean;
    }
  | {
      ok: false;
      code: "VERDICT_REJECTED" | "ARTIFACT_INVALID";
      message: string;
      reasons?: VerificationRejection[];
    };

export async function createCommitment(
  result: VerificationResult,
  deps: CreateCommitmentDeps,
): Promise<CreateCommitmentResult> {
  if (result.verdict !== "ACCEPTED") {
    return {
      ok: false,
      code: "VERDICT_REJECTED",
      message: "REJECTED candidates never become commitments",
      reasons: result.reasons,
    };
  }
  const c = result.candidate;
  const commitmentId = commitmentKeyOf(c);

  // dedup (D-237-Q5): the content key IS the id — an existing row is
  // by construction the same transition; return it, never rewrite.
  const existing = deps.store.get(commitmentId);
  if (existing) {
    return { ok: true, artifact: existing.artifact, created: false };
  }

  const unsigned: UnsignedCommitment = {
    schema: STATE_TRANSITION_COMMITMENT_SCHEMA_ID,
    commitmentId: {
      namespace: "agentbadge:commitment",
      referenceType: "id",
      value: commitmentId,
    },
    subjectAssetRef: c.subjectAssetRef,
    fromState: c.fromState,
    toState: c.toState,
    causationEventRefs: c.causationEventRefs,
    ...(c.relatedSettlementRefs !== undefined
      ? { relatedSettlementRefs: c.relatedSettlementRefs }
      : {}),
    policyHash: result.policyHash,
    evidenceRoot: evidenceRootOf(c),
    verificationResult: "ACCEPTED",
    verifierVersion: VERIFIER_VERSION,
  };
  const signature = {
    scheme: "eip712",
    value: await deps.signer.sign(unsigned),
  };
  const artifact = StateTransitionCommitmentSchema.safeParse({
    ...unsigned,
    signature,
    artifactHash: {
      algorithm: "KECCAK-256",
      value: artifactHashOf({ ...unsigned, signature }),
    },
  });
  if (!artifact.success) {
    return {
      ok: false,
      code: "ARTIFACT_INVALID",
      message: `built artifact failed schema: ${artifact.error.issues[0]?.message ?? "parse failed"}`,
    };
  }
  deps.store.put({
    artifact: artifact.data,
    storedAt: new Date().toISOString(),
  });
  deps.anchors?.enqueue(artifact.data);
  return { ok: true, artifact: artifact.data, created: true };
}
