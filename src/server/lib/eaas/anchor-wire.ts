/**
 * 237-10 N-20/N-18: the EaaS anchorer wiring — extracted from
 * wiring/eaas.ts (300-line limit). Binds the anchorer to:
 *  - expectedEvaluator = the verdict signer's address — the N-20
 *    integrity gate refuses a store-writer's re-signed forgery;
 *  - findAnchor with expectedSender = the ops EOA — the N-2 heal only
 *    applies to OUR sender (squatter memos can't shadow it);
 *  - mirrorLogs = Hedera mirror-node topic query (N-18) — the heal
 *    lookup that doesn't burn relay-cap block paging.
 */
import type { Hex } from "viem";
import { createAnchorer, createFindAnchor, createMirrorLogs } from "./anchor";
import type { AnchorStore } from "./anchor-store";
import type { StoredVerdict } from "./store";
import type { SendAnchorFn } from "./anchor";

export function wireAnchoring(deps: {
  anchorStore: AnchorStore;
  verdicts: { get(verdictId: Hex): StoredVerdict | undefined };
  memo: `0x${string}`;
  opsAddress: `0x${string}`;
  send: SendAnchorFn;
  expectedEvaluator: `0x${string}`;
  /** N-38/N-46: REQUIRED — verdict artifact.chainId must match the
   *  signing chain; omitting it silently disables the gate. */
  chainId: number;
  retries: number;
  read: Parameters<typeof createFindAnchor>[0]["read"];
}) {
  return createAnchorer({
    store: deps.anchorStore,
    verdicts: deps.verdicts,
    memo: deps.memo,
    selfAddress: deps.opsAddress,
    send: deps.send,
    retries: deps.retries,
    backoffMs: 5_000,
    expectedEvaluator: deps.expectedEvaluator,
    expectedChainId: deps.chainId,
    findAnchor: createFindAnchor({
      read: deps.read,
      memo: deps.memo,
      expectedSender: deps.opsAddress,
      mirrorLogs: createMirrorLogs(
        process.env.ARC_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com",
      ),
      // N-28: bound the RPC fallback — a mirror miss on a fresh anchor
      // would otherwise scan genesis→head in 1k-block pages per attempt.
      lookbackBlocks: 20_000n,
    }),
  });
}
