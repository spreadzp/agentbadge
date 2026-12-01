/**
 * SLICE-237-3/237-10: createCommitment — an ACCEPTED candidate becomes
 * the immutable artifact (extracted for the max-lines bound; schemas +
 * digest helpers stay in artifact.ts).
 *
 * 237-10 audit fixes (H-1/H-2/M-1):
 *   - the dedup key binds the transition — on a hit the SEALED fields
 *     (policyHash, evidenceRoot, verifierVersion, settlementRefs) are
 *     compared too: mismatch → COMMITMENT_CONFLICT, not a silent
 *     first-write-wins;
 *   - a dedup hit still calls anchors.enqueue — a crash between the
 *     original put and enqueue can no longer orphan the artifact;
 *   - a per-commitmentId mutex serializes get→sign→put — two
 *     concurrent creates for one transition can't both "create";
 *   - the result carries storedAt (the row's own timestamp — the
 *     projection's createdAt source) and code:"EXISTS" on dedup hits.
 */
import { canonicalJson } from "../../eaas/verdict";
import { logger } from "@agentbadge/passport/logger";
import { artifactIntegrityIssues } from "./integrity";
import {
  artifactHashOf,
  commitmentKeyOf,
  evidenceRootOf,
  STATE_TRANSITION_COMMITMENT_SCHEMA_ID,
  StateTransitionCommitmentSchema,
  type StateTransitionCommitment,
  type UnsignedCommitment,
} from "./artifact";
import type { TransitionCandidate } from "./candidate";
import type { CommitmentSigner } from "./commitment-signer";
import type {
  VerificationRejection,
  VerificationResult,
} from "./verification-types";
import { VERIFIER_VERSION } from "./verification-types";

/** Narrow store surface — the real impl lives in store.ts (json file,
 *  verdict-store pattern). put is idempotent on commitmentId and
 *  returns the row actually stored (M-1: created is honest). */
export interface CommitmentStorePort {
  get(
    commitmentId: string,
  ):
    | { artifact: StateTransitionCommitment; storedAt: string }
    | undefined;
  put(stored: {
    artifact: StateTransitionCommitment;
    storedAt: string;
  }): {
    created: boolean;
    stored: { artifact: StateTransitionCommitment; storedAt: string };
  };
}

export interface CreateCommitmentDeps {
  signer: CommitmentSigner;
  store: CommitmentStorePort;
  /** 237-5 outbox seam — invoked synchronously right after the artifact
   *  put when created (D-237-Q2 "одна транзакция"). 237-10 H-2: dedup
   *  hits enqueue TOO — an orphaned artifact self-heals. */
  anchors?: { enqueue(artifact: StateTransitionCommitment): void };
}

export type CreateCommitmentResult =
  | {
      ok: true;
      artifact: StateTransitionCommitment;
      created: boolean;
      /** The row's storedAt — the projection's createdAt source; the
       *  caller must NOT mint its own timestamp (rebuild bit-stability,
       *  M-1). */
      storedAt: string;
      /** Set on a dedup hit — "already stored" ≠ "just written" (nit). */
      code?: "EXISTS";
    }
  | {
      ok: false;
      code: "VERDICT_REJECTED" | "ARTIFACT_INVALID" | "COMMITMENT_CONFLICT";
      message: string;
      reasons?: VerificationRejection[];
      /** Sealed-field diffs behind COMMITMENT_CONFLICT (H-1). */
      conflicts?: string[];
    };

/** Sealed fields the dedup key does NOT bind (H-1) — a same-id row
 *  must carry identical content or the caller learns the truth. */
function contentConflicts(
  stored: StateTransitionCommitment,
  unsigned: UnsignedCommitment,
): string[] {
  const out: string[] = [];
  if (stored.policyHash.value !== unsigned.policyHash.value) {
    out.push(
      `policyHash ${stored.policyHash.value} ≠ ${unsigned.policyHash.value}`,
    );
  }
  if (stored.evidenceRoot.value !== unsigned.evidenceRoot.value) {
    out.push(
      `evidenceRoot ${stored.evidenceRoot.value} ≠ ${unsigned.evidenceRoot.value}`,
    );
  }
  if (stored.verifierVersion !== unsigned.verifierVersion) {
    out.push(
      `verifierVersion ${stored.verifierVersion} ≠ ${unsigned.verifierVersion}`,
    );
  }
  if (
    canonicalJson(stored.relatedSettlementRefs ?? null) !==
    canonicalJson(unsigned.relatedSettlementRefs ?? null)
  ) {
    out.push("relatedSettlementRefs differ");
  }
  return out;
}

function unsignedOf(
  c: TransitionCandidate,
  policyHash: UnsignedCommitment["policyHash"],
): UnsignedCommitment {
  return {
    schema: STATE_TRANSITION_COMMITMENT_SCHEMA_ID,
    commitmentId: {
      namespace: "agentbadge:commitment",
      referenceType: "id",
      value: commitmentKeyOf(c),
    },
    subjectAssetRef: c.subjectAssetRef,
    fromState: c.fromState,
    toState: c.toState,
    causationEventRefs: c.causationEventRefs,
    ...(c.relatedSettlementRefs !== undefined
      ? { relatedSettlementRefs: c.relatedSettlementRefs }
      : {}),
    policyHash,
    evidenceRoot: evidenceRootOf(c),
    verificationResult: "ACCEPTED",
    verifierVersion: VERIFIER_VERSION,
  };
}

/** M-1: per-commitmentId mutex — serializes get→sign→put so two
 *  concurrent calls for one transition can't both "create" (the second
 *  lands on the honest dedup/conflict path instead). */
const inFlightCreates = new Map<string, Promise<CreateCommitmentResult>>();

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
  const commitmentId = commitmentKeyOf(result.candidate);
  const prev = inFlightCreates.get(commitmentId);
  // F-6: a failed predecessor must not poison the queue — swallow its
  // rejection so each create runs its own body honestly.
  const run = (prev ?? Promise.resolve({} as CreateCommitmentResult))
    .catch(() => ({}) as CreateCommitmentResult)
    .then(() => createBody(result.candidate, result.policyHash, deps));
  inFlightCreates.set(commitmentId, run);
  try {
    return await run;
  } finally {
    if (inFlightCreates.get(commitmentId) === run) {
      inFlightCreates.delete(commitmentId);
    }
  }
}

/** N-16: a corrupt/missing anchor row must not break create — the
 *  artifact is already durable; sweepUnanchored heals the gap later. */
function enqueueSafe(
  deps: CreateCommitmentDeps,
  artifact: StateTransitionCommitment,
): void {
  try {
    deps.anchors?.enqueue(artifact);
  } catch (e) {
    logger.warn("commitment anchor enqueue failed — sweepable later", {
      commitmentId: artifact.commitmentId.value,
      err: e instanceof Error ? e.message : String(e),
    });
  }
}

async function createBody(
  c: TransitionCandidate,
  policyHash: UnsignedCommitment["policyHash"],
  deps: CreateCommitmentDeps,
): Promise<CreateCommitmentResult> {
  const unsigned = unsignedOf(c, policyHash);

  // dedup (D-237-Q5): the content key IS the id. H-1: id binds the
  // transition — the SEALED fields must now agree too, or it's a
  // conflict, not a silent first-write-wins.
  const existing = deps.store.get(unsigned.commitmentId.value);
  if (existing) {
    const conflicts = contentConflicts(existing.artifact, unsigned);
    // F-18: a tampered stored row surfaces as a conflict — never as
    // an ok:true "EXISTS" that a caller might trust.
    conflicts.push(
      ...artifactIntegrityIssues(existing.artifact, {
        // N-12: full signature leg — deps.signer IS the expected signer.
        expectedSigner: deps.signer.address,
        chainId: deps.signer.chainId,
      }).map((i) => `stored artifact integrity: ${i}`),
    );
    if (conflicts.length > 0) {
      return {
        ok: false,
        code: "COMMITMENT_CONFLICT",
        message: `commitmentId exists with different sealed content`,
        conflicts,
      };
    }
    enqueueSafe(deps, existing.artifact);
    return {
      ok: true,
      artifact: existing.artifact,
      created: false,
      storedAt: existing.storedAt,
      code: "EXISTS",
    };
  }

  const signature = {
    scheme: "eip712" as const,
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
  const put = deps.store.put({
    artifact: artifact.data,
    storedAt: new Date().toISOString(),
  });
  if (!put.created) {
    // lost a multi-process race — the winner's content still rules.
    const conflicts = contentConflicts(put.stored.artifact, unsigned);
    // N-12: the race branch gets the same integrity+signature gate.
    conflicts.push(
      ...artifactIntegrityIssues(put.stored.artifact, {
        expectedSigner: deps.signer.address,
        chainId: deps.signer.chainId,
      }).map((i) => `stored artifact integrity: ${i}`),
    );
    if (conflicts.length > 0) {
      return {
        ok: false,
        code: "COMMITMENT_CONFLICT",
        message: `commitmentId exists with different sealed content`,
        conflicts,
      };
    }
    enqueueSafe(deps, put.stored.artifact);
    return {
      ok: true,
      artifact: put.stored.artifact,
      created: false,
      storedAt: put.stored.storedAt,
      code: "EXISTS",
    };
  }
  enqueueSafe(deps, artifact.data);
  return {
    ok: true,
    artifact: artifact.data,
    created: true,
    storedAt: put.stored.storedAt,
  };
}
