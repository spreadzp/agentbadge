/**
 * Verify-side memo anchor reads — moved out of lib/eaas/anchor.ts
 * (154-4) so the anchor module stays under the file-size gate while
 * the lookup surface lives next to lib/verify/lookup.ts (180-1).
 *
 * createFindAnchor: getLogs(Memo, memoId) → tx + block + memoData +
 * block time. The event-shape decode lives here, next to the send path
 * it verifies.
 */

import type { Hex } from "viem";
import { MEMO_ABI } from "@agentbadge/circle-payments";
import type { AnchorStatus } from "../eaas/anchor";

/** Onchain memo hit — event fields needed by the public verify endpoint. */
export interface AnchorLookupResult {
  txHash: Hex;
  blockNumber: bigint;
  /** Memo event `memo` bytes — must equal AnchorRecord.artifactHash. */
  memoData: Hex;
  blockTime?: number;
  /** 237-10 F-8: when expectedSender was supplied, whether the returned
   *  log actually came from it. false = only a squatter's log exists —
   *  callers must treat the anchor as absent, not "anchored". */
  senderMatch?: boolean;
}

export type FindAnchorFn = (
  memoId: Hex,
) => Promise<AnchorLookupResult | null>;

/**
 * FindAnchorFn factory — wiring passes the viem publicClient.
 */
export function createFindAnchor(deps: {
  read: {
    getLogs: (a: {
      address: `0x${string}`;
      event: unknown;
      args: { memoId: Hex };
    }) => Promise<
      readonly { transactionHash: Hex; blockNumber: bigint; args: unknown }[]
    >;
    getBlock: (a: {
      blockNumber: bigint;
    }) => Promise<{ timestamp: bigint }>;
  };
  memo: `0x${string}`;
  /** 237-10 M-7: the Memo contract has no owner-gate — anyone may emit
   *  Memo(sender, …, memoId, memo) for an existing memoId. When set,
   *  logs are preferentially matched on this sender so a squatter's
   *  earlier log can't shadow the real anchor; a squatter-only result
   *  still surfaces (first log) so contextMatches reports it. */
  expectedSender?: `0x${string}`;
}): FindAnchorFn {
  return async (memoId) => {
    const logs = await deps.read.getLogs({
      address: deps.memo,
      event: MEMO_ABI[2],
      args: { memoId },
    });
    const expected = deps.expectedSender?.toLowerCase();
    const matched = expected
      ? logs.find(
          (l) =>
            (l.args as { sender?: string }).sender?.toLowerCase() ===
            expected,
        )
      : undefined;
    const log = matched ?? logs[0];
    if (!log) return null;
    const block = await deps.read
      .getBlock({ blockNumber: log.blockNumber })
      .catch(() => null);
    return {
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      memoData: (log.args as { memo: Hex }).memo,
      ...(block ? { blockTime: Number(block.timestamp) } : {}),
      // F-8: expectedSender set + no matching log → the hit is a
      // squatter's. Flag it so verify can't report a squat as ours.
      ...(expected !== undefined
        ? { senderMatch: matched !== undefined }
        : {}),
    };
  };
}

export interface AnchorVerifyResult {
  signatureValid: boolean;
  signer: Hex;
  chainId: number;
  anchor: {
    status: AnchorStatus | "none";
    found: boolean;
    memoId?: Hex;
    txHash?: Hex;
    contextMatches: boolean;
    blockTime?: number;
  };
}
