/** Verify-side memo anchor reads (154-4, lives by lib/verify).
 *  createFindAnchor: getLogs(Memo, memoId) → tx + block + memoData +
 *  block time, decoded next to the send path it verifies. */

import { decodeAbiParameters, toEventSelector, type Hex } from "viem";
import { logger } from "@agentbadge/passport/logger";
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
  /** N-18 mirror-node seam — logs by topic, no block paging. */
  mirrorLogs?: (a: {
    contract: `0x${string}`;
    memoId: Hex;
    /** N-32: expected sender → topic1 filter server-side. */
    sender?: `0x${string}`;
  }) => Promise<
    readonly {
      transactionHash: Hex;
      blockNumber: bigint;
      /** N-39/N-50: log_index restarts per execution — order by
       *  (block, consensus timestamp ns string, index). */
      index?: number;
      timestamp?: string;
      sender?: string;
      /** Raw non-indexed event data — decoded for memoData. */
      data: Hex;
    }[]
  >;
  memo: `0x${string}`;
  /** 237-10 M-7/N-32: Memo is ungated — a squatter can emit the same
   *  memoId. When set, sender-matching wins; squatter-only hits still
   *  surface so contextMatches can flag them. */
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
    // N-18/N-32: mirror by topic — no block paging. A miss (unwired,
    // empty, or squatter-only under a pinned sender) falls through to
    // bounded RPC: a >25-event flood can't hide our anchor.
    if (deps.mirrorLogs) {
      const hits = await deps.mirrorLogs({
        contract: deps.memo,
        memoId,
        ...(deps.expectedSender !== undefined
          ? { sender: deps.expectedSender }
          : {}),
      }).catch((e) => {
        // N-48: mirror failures must be VISIBLE — a silent fall-
        // through hid the missing timestamp range for a whole round.
        logger.warn("mirror logs lookup failed — RPC fallback", {
          err: e instanceof Error ? e.message : String(e),
        });
        return [];
      });
      const expected = deps.expectedSender?.toLowerCase();
      const ours = expected
        ? hits.filter((h) => h.sender?.toLowerCase() === expected)
        : hits;
      const usable = expected !== undefined ? ours : hits;
      if (usable.length > 0) {
        // N-27/N-39/N-50: sort (block, consensus ts, index) — index
        // restarts per execution; consensus ts orders same-block txs.
        return usable
          .map((h) => ({
            transactionHash: h.transactionHash,
            blockNumber: h.blockNumber,
            ts: parseConsTs(h.timestamp),
            logIndex: h.index ?? 0,
            args: { sender: h.sender, memo: decodeMemoData(h.data) },
          }))
          .sort((a, b) =>
            a.blockNumber !== b.blockNumber
              ? a.blockNumber < b.blockNumber ? -1 : 1
              : a.ts !== b.ts ? (a.ts < b.ts ? -1 : 1)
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
    const logs = await getAllLogs(memoId); // asc order both paths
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

/** Mirror consensus timestamp "secs.nanos" → nanos as bigint. */
function parseConsTs(ts?: string): bigint {
  const [sec = "0", ns = "0"] = (ts ?? "").split(".");
  return BigInt(sec) * 1_000_000_000n + BigInt(ns.padEnd(9, "0").slice(0, 9));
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
  const topic0 = toEventSelector(MEMO_ABI[2] as never); // Memo
  return async (a: {
    contract: `0x${string}`;
    memoId: Hex;
    sender?: `0x${string}`;
    /** N-48: mirror REQUIRES a timestamp range ≤7d — without one the
     *  node 400s and the whole mirror path silently never ran. Anchors
     *  are recent by construction; older rows fall through to RPC. */
    sinceSec?: number;
    untilSec?: number;
  }) => {
    const until = a.untilSec ?? Math.floor(Date.now() / 1000) + 60; // N-56d clock skew
    const since = a.sinceSec ?? until - 7 * 86_400 + 60;
    // N-32: topic1 = sender (left-padded to 32 bytes) — the ungated
    // Memo contract can't flood our anchor out of the window.
    const t1 = a.sender
      ? `&topic1=0x${a.sender.slice(2).toLowerCase().padStart(64, "0")}`
      : "";
    // N-41: a stalled mirror must not hang findAnchor forever.
    // N-48: the query REQUIRES a timestamp range ≤7d — nanos form.
    const res = await fetch(
      `${mirrorUrl}/api/v1/contracts/${a.contract}/results/logs?topic0=${topic0}&topic3=${a.memoId}${t1}&timestamp=gte:${since}.000000000&timestamp=lte:${until}.999999999&order=desc&limit=25`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    const body = (await res.json()) as {
      logs?: {
        transaction_hash: Hex;
        block_number: number;
        index?: number;
        timestamp?: string;
        topics?: Hex[];
        data: Hex;
      }[];
    };
    return (body.logs ?? []).map((l) => ({
      transactionHash: l.transaction_hash,
      blockNumber: BigInt(l.block_number),
      index: l.index ?? 0, // N-39/N-50: execution-local; ts orders
      timestamp: l.timestamp,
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
