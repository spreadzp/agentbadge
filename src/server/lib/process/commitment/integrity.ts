/**
 * SLICE-237-10 (audit H-4): artifact integrity assertions — the checks
 * nothing performed after creation. Until this file existed the
 * artifactHash, the signature and commitmentId were computed ONCE at
 * sign-time and never re-verified: a tampered store row would be
 * re-anchored and re-projected invisibly.
 *
 *   artifactIntegrityIssues(artifact, opts) → string[]
 *
 * Pure + synchronous (sha256/keccak256/recover are local): reconcile
 * reports them as mismatches, the outbox refuses to spend gas on a
 * bad artifact, the projection fold skips a row that fails.
 */
import type { StateTransitionCommitment } from "./artifact";
import type { TransitionCandidate } from "./candidate";
import {
  artifactHashOf,
  commitmentKeyOf,
  StateTransitionCommitmentSchema,
} from "./artifact";
import { verifyCommitmentSignature } from "./commitment-signer";

export interface ArtifactIntegrityOpts {
  /** Expected EIP-712 signer (verdict-family EOA). With `chainId`,
   *  enables the signature check — omit for hash/id-only assertions
   *  (reconcile without key context, outbox before send). */
  expectedSigner?: string;
  chainId?: number;
}

/** Structural minimum the dedup key reads — artifact and candidate
 *  both satisfy it. */
export function artifactKeyFields(a: StateTransitionCommitment): Pick<
  TransitionCandidate,
  "subjectAssetRef" | "fromState" | "toState" | "causationEventRefs"
> {
  return {
    subjectAssetRef: a.subjectAssetRef,
    fromState: a.fromState,
    toState: a.toState,
    causationEventRefs: a.causationEventRefs,
  };
}

/** Empty array = clean. Every entry is a human-readable violation. */
export function artifactIntegrityIssues(
  artifact: unknown,
  opts: ArtifactIntegrityOpts = {},
): string[] {
  const parsed = StateTransitionCommitmentSchema.safeParse(artifact);
  if (!parsed.success) {
    return [
      `schema: ${parsed.error.issues[0]?.message ?? "artifact failed parse"}`,
    ];
  }
  const a = parsed.data;
  const issues: string[] = [];

  const expectedKey = commitmentKeyOf(artifactKeyFields(a));
  if (a.commitmentId.value !== expectedKey) {
    issues.push(
      `commitmentId ${a.commitmentId.value} ≠ recomputed key ${expectedKey}`,
    );
  }

  const expectedHash = artifactHashOf({
    ...artifactKeyFields(a),
    schema: a.schema,
    commitmentId: a.commitmentId,
    policyHash: a.policyHash,
    evidenceRoot: a.evidenceRoot,
    verificationResult: a.verificationResult,
    verifierVersion: a.verifierVersion,
    ...(a.relatedSettlementRefs !== undefined
      ? { relatedSettlementRefs: a.relatedSettlementRefs }
      : {}),
    signature: a.signature,
  });
  if (a.artifactHash.value !== expectedHash) {
    issues.push(
      `artifactHash ${a.artifactHash.value} ≠ recomputed ${expectedHash}`,
    );
  }

  if (opts.expectedSigner !== undefined && opts.chainId !== undefined) {
    // N-56a: an unrecoverable signature can THROW (bad v/r/s) — that
    // must fail the gate, not the attempt (stuck-pending class).
    try {
      if (!verifyCommitmentSignature(a, opts.expectedSigner, opts.chainId)) {
        issues.push(`signature does not recover ${opts.expectedSigner}`);
      }
    } catch {
      issues.push("signature malformed");
    }
  }
  return issues;
}
