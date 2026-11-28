/**
 * SLICE-237-4: commitment anchoring — send-side memo mechanics only
 * (D-235-28). One Memo call per commitment:
 *
 *   memo(target, "0x", memoIdFor("process", commitmentId), artifactHash)
 *
 * `artifactHash` is the keccak256 canonical-artifact digest from 237-3
 * (NOT sha256 — different digest purposes, R3-4 landmine). The memoId
 * is derived deterministically from the commitmentId, which is itself
 * the Q5 content key → commitmentId ↔ anchor is 1:1 by construction;
 * a repeat send of the same pair emits the same memoId (idempotent
 * at the lookup level — record-level dedup is the 237-5 outbox).
 *
 * Statuses/backoff/retry are deliberately absent — 237-5 owns the
 * async outbox. The send goes through the shared SendAnchorFn seam
 * (eaas/anchor.ts; prod wiring uses mkEoaSend over the ops wallet).
 */
import { encodeFunctionData } from "viem";
import type { Hex } from "viem";
import { MEMO_ABI, memoIdFor } from "@agentbadge/circle-payments";
import type { AnchorSendResult, SendAnchorFn } from "../../eaas/anchor";
import type { StateTransitionCommitment } from "./artifact";

/** Memo memoId namespace for commitment anchors — the fixed
 *  "process" prefix; distinct from eaas / eaas-eval / chain /
 *  settlement / venue-* / witness / agentbadge (prefix audit 237-4). */
export const COMMITMENT_MEMO_NAMESPACE = "process";

export function commitmentMemoId(commitmentId: string): Hex {
  return memoIdFor(COMMITMENT_MEMO_NAMESPACE, commitmentId);
}

export interface AnchorCommitmentDeps {
  /** Memo contract address (MEMO_CONTRACT on the venue chain). */
  memo: `0x${string}`;
  /** Self-anchor fallback target — the sender EOA (calling memo with
   *  empty calldata may revert; the verdict anchor uses the same rule). */
  selfAddress: `0x${string}`;
  send: SendAnchorFn;
}

/** The encoded memo call — `target` overrides the self-anchor
 *  default (e.g. the subject agent wallet when the pipeline knows it). */
export function commitmentAnchorTxData(
  deps: Pick<AnchorCommitmentDeps, "memo" | "selfAddress">,
  commitmentId: string,
  artifactHash: Hex,
  target?: `0x${string}`,
): { to: `0x${string}`; data: Hex } {
  return {
    to: deps.memo,
    data: encodeFunctionData({
      abi: MEMO_ABI,
      functionName: "memo",
      args: [
        target ?? deps.selfAddress,
        "0x",
        commitmentMemoId(commitmentId),
        artifactHash,
      ],
    }),
  };
}

/**
 * Fire the memo tx — returns the send result plus the memoId so the
 * 237-5 outbox can persist it without recomputing. Fire-and-forget
 * callers may ignore the promise; failures surface to the outbox.
 */
export async function anchorCommitment(
  artifact: Pick<
    StateTransitionCommitment,
    "commitmentId" | "artifactHash"
  >,
  deps: AnchorCommitmentDeps,
  target?: `0x${string}`,
): Promise<AnchorSendResult & { memoId: Hex }> {
  const memoId = commitmentMemoId(artifact.commitmentId.value);
  const res = await deps.send(
    commitmentAnchorTxData(
      deps,
      artifact.commitmentId.value,
      artifact.artifactHash.value as Hex,
      target,
    ),
  );
  return { ...res, memoId };
}
