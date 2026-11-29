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
 *
 * 237-10 N-3: an unbounded getLogs in viem 2.x omits fromBlock/toBlock,
 * which nodes interpret as `latest..latest` — a lookup that only ever
 * sees the head block. The factory pages bounded windows from
 * `fromBlock` to head (getBlockNumber) instead; Hedera's relay caps
 * range size, so genesis→latest in one call isn't viable either.
 */
export function createFindAnchor(deps: {
  read: {
    getLogs: (a: {
      address: `0x${string}`;
      event: unknown;
      args: { memoId: Hex };
      /** Optional range — undefined fields are omitted on the wire. */
      fromBlock?: bigint;
      toBlock?: bigint;
    }) => Promise<
      readonly { transactionHash: Hex; blockNumber: bigint; args: unknown }[]
    >;
    getBlock: (a: {
      blockNumber: bigint;
    }) => Promise<{ timestamp: bigint }>;
    /** Head block for paging — without it the lookup falls back to a
     *  single unbounded call (latest-only on most nodes). */
    getBlockNumber?: () => Promise<bigint>;
  };
  memo: `0x${string}`;
  /** 237-10 M-7: the Memo contract has no owner-gate — anyone may emit
   *  Memo(sender, …, memoId, memo) for an existing memoId. When set,
   *  logs are preferentially matched on this sender so a squatter's
   *  earlier log can't shadow the real anchor; a squatter-only result
   *  still surfaces (first log) so contextMatches reports it. */
  expectedSender?: `0x${string}`;
  /** First block to scan — e.g. the memo contract's deploy block.
   *  Default: `head − lookbackBlocks` when lookbackBlocks is set,
   *  else 0 (genesis). */
  fromBlock?: bigint;
  /** Scan at most this many blocks back from head — the cheap bound
   *  for callers that don't know the deploy block. */
  lookbackBlocks?: bigint;
  /** Last block to scan — default: current head via getBlockNumber. */
  toBlock?: bigint;
  /** Paging window in blocks — default 50_000 (keeps each call under
   *  typical relay caps). */
  window?: bigint;
}): FindAnchorFn {
  const window = deps.window ?? 50_000n;
  const getAllLogs = async (memoId: Hex) => {
    const head =
      deps.toBlock ?? (await deps.read.getBlockNumber?.().catch(() => undefined));
    const base = {
      address: deps.memo,
      event: MEMO_ABI[2],
      args: { memoId },
    };
    if (head === undefined) {
      return deps.read.getLogs(base); // no head source → legacy single call
    }
    const start =
      deps.fromBlock ??
      (deps.lookbackBlocks !== undefined && deps.lookbackBlocks < head
        ? head - deps.lookbackBlocks
        : 0n);
    const all: {
      transactionHash: Hex;
      blockNumber: bigint;
      args: unknown;
    }[] = [];
    for (let from = start; from <= head; from += window) {
      const to = from + window - 1n > head ? head : from + window - 1n;
      all.push(
        ...(await deps.read.getLogs({ ...base, fromBlock: from, toBlock: to })),
      );
    }
    return all;
  };
  return async (memoId) => {
    const logs = await getAllLogs(memoId);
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
