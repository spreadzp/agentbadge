/**
 * Verify-side memo anchor reads — moved out of lib/eaas/anchor.ts
 * (154-4) so the anchor module stays under the file-size gate while
 * the lookup surface lives next to lib/verify/lookup.ts (180-1).
 *
 * createFindAnchor: getLogs(Memo, memoId) → tx + block + memoData +
 * block time. The event-shape decode lives here, next to the send path
 * it verifies.
 */

import { decodeAbiParameters, toEventSelector, type Hex } from "viem";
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
 * 237-10 N-3/N-18/N-19: an unbounded getLogs omits the range (nodes
 * read `latest` only); Hashio caps ranges at 1,000 blocks. Order of
 * lookup: mirror-node topic query (no paging) → bounded RPC paging
 * `fromBlock`→head with adaptive window halving on range-cap errors.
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
    /** Head block for paging — REQUIRED (N-19): an unbounded getLogs
     *  hits `latest` only, and a swallowed head error turns the lookup
     *  fail-open. */
    getBlockNumber: () => Promise<bigint>;
  };
  /** N-18 mirror-node seam: Hedera `/contracts/{c}/results/logs` serves
   *  logs by topic without block paging — the lookup's primary path
   *  when wired (memoId is Memo topic3). */
  mirrorLogs?: (a: {
    contract: `0x${string}`;
    memoId: Hex;
    /** N-32: expected sender → topic1 filter server-side. */
    sender?: `0x${string}`;
  }) => Promise<
    readonly {
      transactionHash: Hex;
      blockNumber: bigint;
      /** N-39: mirror log_index — same-block ordering. */
      index?: number;
      sender?: string;
      /** Raw non-indexed event data — decoded for memoData. */
      data: Hex;
    }[]
  >;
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
  /** Paging window in blocks — default 1_000 (Hashio's relay cap,
   *  N-18); pages halve further on a range-cap error. */
  window?: bigint;
}): FindAnchorFn {
  const window0 = deps.window !== undefined && deps.window > 0n ? deps.window : 1_000n; // N-44
  const getAllLogs = async (memoId: Hex) => {
    const base = {
      address: deps.memo,
      event: MEMO_ABI[2],
      args: { memoId },
    };
    // N-18/N-32: mirror node by topic — no block paging. A miss
    // (unwired, empty, or SQUATTER-ONLY hits when expectedSender is
    // pinned — N-32) falls through to bounded RPC paging: an attacker
    // flooding >25 Memo events must not hide our anchor.
    if (deps.mirrorLogs) {
      const hits = await deps.mirrorLogs({
        contract: deps.memo,
        memoId,
        ...(deps.expectedSender !== undefined
          ? { sender: deps.expectedSender }
          : {}),
      }).catch(() => []); // mirror down → bounded RPC scan, not fail
      const expected = deps.expectedSender?.toLowerCase();
      const ours = expected
        ? hits.filter((h) => h.sender?.toLowerCase() === expected)
        : hits;
      const usable = expected !== undefined ? ours : hits;
      if (usable.length > 0) {
        // N-27/N-39: mirror returns DESC — reverse to chronological,
        // then stable-sort (blockNumber, logIndex) so same-block ties
        // keep the reversed order and .at(-1) is truly the latest.
        return usable
          .map((h) => ({
            transactionHash: h.transactionHash,
            blockNumber: h.blockNumber,
            logIndex: h.index ?? 0,
            args: { sender: h.sender, memo: decodeMemoData(h.data) },
          }))
          .reverse()
          .sort((a, b) =>
            a.blockNumber < b.blockNumber
              ? -1
              : a.blockNumber > b.blockNumber
                ? 1
                : a.logIndex - b.logIndex,
          );
      }
    }
    const head = deps.toBlock ?? (await deps.read.getBlockNumber());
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
    // N-29: the learned window is hoisted OUT of the page loop and
    // only ever shrinks — a cap error citing a number ≥ w can't pin
    // or grow it, and the clamp applies to every later page too.
    let w = window0;
    for (let from = start; from <= head; ) {
      const to = from + w - 1n > head ? head : from + w - 1n;
      try {
        all.push(
          ...(await deps.read.getLogs({
            ...base,
            fromBlock: from,
            toBlock: to,
          })),
        );
        from = to + 1n;
      } catch (e) {
        // N-18/N-29: strictly-decreasing adaptive halving on relay
        // range caps; other errors propagate to failAttempt (N-4).
        if (w > 1n && /block range|range.*limit|too many blocks/i.test(
          String(e),
        )) {
          const cap = /range:?\s*(\d+)/i.exec(String(e))?.[1];
          const c = cap !== undefined ? BigInt(cap) : 0n;
          w = c > 0n && c < w ? c : w / 2n;
          continue;
        }
        throw e;
      }
    }
    return all;
  };
  return async (memoId) => {
    const logs = await getAllLogs(memoId);
    const expected = deps.expectedSender?.toLowerCase();
    const matching = expected
      ? logs.filter(
          (l) =>
            (l.args as { sender?: string }).sender?.toLowerCase() ===
            expected,
        )
      : [];
    // N-26/N-27: the LATEST log wins on both paths — a sender that
    // first emitted a wrong memoData then re-anchored correctly must
    // surface, and the squatter fallback takes the newest too.
    const log = matching.at(-1) ?? logs.at(-1);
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
        ? { senderMatch: matching.length > 0 }
        : {}),
    };
  };
}

/** Decode Memo's non-indexed args (callDataHash, memo, memoIndex) →
 *  the `memo` bytes the record's artifactHash must equal. */
function decodeMemoData(data: Hex): Hex {
  const [, memo] = decodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "bytes" },
      { type: "uint256" },
    ],
    data,
  );
  return memo;
}

/**
 * N-18: Hedera mirror-node logs client — `GET /contracts/{c}/results/
 * logs?topic0={Memo sig}&topic3={memoId}&order=desc`. Topic order:
 * sender(1), target(2), memoId(3). Answers "did the anchor land" in
 * one REST call — the heal path's relay-cap-immune lookup.
 */
export function createMirrorLogs(mirrorUrl: string) {
  const topic0 = toEventSelector(MEMO_ABI[2] as never);
  return async (a: {
    contract: `0x${string}`;
    memoId: Hex;
    sender?: `0x${string}`;
  }) => {
    // N-32: topic1 = sender (left-padded to 32 bytes) — the ungated
    // Memo contract can't flood our anchor out of the window.
    const t1 = a.sender
      ? `&topic1=0x${a.sender.slice(2).toLowerCase().padStart(64, "0")}`
      : "";
    // N-41: a stalled mirror must not hang findAnchor forever.
    const res = await fetch(
      `${mirrorUrl}/api/v1/contracts/${a.contract}/results/logs?topic0=${topic0}&topic3=${a.memoId}${t1}&order=desc&limit=25`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    const body = (await res.json()) as {
      logs?: {
        transaction_hash: Hex;
        block_number: number;
        index?: number;
        topics?: Hex[];
        data: Hex;
      }[];
    };
    return (body.logs ?? []).map((l) => ({
      transactionHash: l.transaction_hash,
      blockNumber: BigInt(l.block_number),
      index: l.index ?? 0, // N-39: same-block ordering
      sender: l.topics?.[1] ? `0x${l.topics[1].slice(-40)}` : undefined,
      data: l.data,
    }));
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
