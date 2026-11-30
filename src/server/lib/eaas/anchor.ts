/**
 * SLICE-154-4: onchain memo-anchoring for VerdictArtifacts — after a
 * verdict is signed, fire-and-forget memo(target,"0x",memoId,hash);
 * the indexed Memo event is a third-party onchain proof. target =
 * consumerWallet else self EOA; never blocks the API response
 * (backoff attempts, ARC_EAAS_ANCHOR_RETRIES default 3);
 * ARC_EAAS_MEMO_ANCHOR=0 disables. 237-10 F-2: same hardening as the
 * commitment outbox — send-only retryable, in-flight coalescing, heal
 * paths, atomic store (./anchor-store.ts).
 */

import type { Account, Chain, Hex } from "viem";
import { memoIdFor } from "@agentbadge/circle-payments";
import { logger } from "@agentbadge/passport/logger";
import { createEaasAttemptEngine } from "./anchor-attempt";
import type { StoredVerdict } from "./store";
import { hashCanonical, type VerdictArtifact } from "./verdict";
import type { AnchorStore } from "./anchor-store";

export type { AnchorStatus, AnchorRecord, AnchorStore } from "./anchor-store";
export { createJsonAnchorStore, createMemoryAnchorStore } from "./anchor-store";

/** keccak256 over the canonical signed artifact — onchain context hash. */
export function artifactHashOf(artifact: VerdictArtifact): Hex {
  return hashCanonical(artifact);
}

/** Memo memoId namespace for verdict anchors (distinct from eaas-eval feedback). */
export function verdictMemoId(verdictId: string): Hex {
  return memoIdFor("eaas", verdictId);
}

/* -------------------------------- anchorer ------------------------------- */

/** Outcome of the memo send — tx + confirmed block for the record. */
export interface AnchorSendResult {
  txHash: Hex;
  blockNumber: bigint;
}

export type SendAnchorFn = (tx: {
  to: `0x${string}`;
  data: Hex;
}) => Promise<AnchorSendResult>;

/**
 * EOA-based SendAnchorFn — shared by the per-verdict anchorer (154-4) and
 * the chain-head flusher (172-3). Throws on revert so callers retry.
 */
export function mkEoaSend(deps: {
  wallet: {
    sendTransaction: (a: {
      account: Account;
      to: `0x${string}`;
      data: Hex;
      chain: Chain;
    }) => Promise<Hex>;
  };
  account: Account;
  read: {
    waitForTransactionReceipt: (a: {
      hash: Hex;
    }) => Promise<{ status: string; blockNumber: bigint }>;
  };
  chain: Chain;
}): SendAnchorFn {
  return async ({ to, data }) => {
    const txHash = await deps.wallet.sendTransaction({
      account: deps.account,
      to,
      data,
      chain: deps.chain,
    });
    const r = await deps.read.waitForTransactionReceipt({ hash: txHash });
    if (r.status !== "success") throw new Error("anchor tx reverted");
    return { txHash, blockNumber: r.blockNumber };
  };
}

export interface AnchorerDeps {
  store: AnchorStore;
  /** Verdict store — resumePending reloads the StoredVerdict body. */
  verdicts: { get(verdictId: Hex): StoredVerdict | undefined };
  memo: `0x${string}`; // Memo contract address
  /** Self-anchor fallback target — the sender EOA. */
  selfAddress: `0x${string}`;
  send: SendAnchorFn;
  /** ARC_EAAS_ANCHOR_RETRIES — attempts before status "failed". */
  retries: number;
  /** Base backoff in ms (exponential: base * 2^attempt). */
  backoffMs: number;
  /** Timer override for tests — default setTimeout. */
  schedule?: (fn: () => void, ms: number) => void;
  /** N-20: REQUIRED — the verdict signer's expected address. The
   *  integrity gate compares artifact.evaluator AND the recovered
   *  signer to it; a re-signed forgery (store-writer's own key as
   *  evaluator) is refused, same threat model as F-3. */
  expectedEvaluator: `0x${string}`;
  /** N-38: when set, the gate refuses a verdict signed for another
   *  chain by the same key. */
  expectedChainId?: number;
  /** 237-10 F-4 (N-1/N-2): EVERY attempt consults the chain first —
   *  a confirmed-but-unrecorded anchor heals instead of a duplicate
   *  memo. Heal requires senderMatch === true (squatter-proof); a
   *  lookup error reschedules (never a blind send). */
  findAnchor?: (memoId: Hex) => Promise<{
    txHash: Hex;
    blockNumber: bigint;
    memoData: Hex;
    /** Must be true for the heal to apply (N-2). */
    senderMatch?: boolean;
  } | null>;
}

export interface VerdictAnchorer {
  /** Fire-and-forget — safe to call without await after verdict
   *  persist. First-write-wins: an existing row is left alone. */
  enqueue(stored: StoredVerdict): void;
  /** Re-attempt PENDING rows after a restart — failed stays terminal;
   *  remaining budget kept (M-2). */
  resumePending(): void;
}

export function createAnchorer(deps: AnchorerDeps): VerdictAnchorer {
  const engine = createEaasAttemptEngine(deps);

  return {
    enqueue(stored) {
      const verdictId = stored.artifact.verdictId;
      // N-34: atomic insert-if-absent under the store lock — a racing
      // enqueue must not reset an in-flight or failed row.
      const memoId = verdictMemoId(verdictId);
      const fresh = deps.store.putIfAbsent
        ? deps.store.putIfAbsent({
            verdictId,
            memoId,
            artifactHash: artifactHashOf(stored.artifact),
            status: "pending",
            attempts: 0,
          })
        : !deps.store.get(verdictId) &&
          (deps.store.put({
            verdictId,
            memoId,
            artifactHash: artifactHashOf(stored.artifact),
            status: "pending",
            attempts: 0,
          }),
          true);
      if (fresh) engine.armTimer(verdictId, stored, 0);
    },
    resumePending() {
      let n = 0;
      for (const rec of deps.store.list()) {
        if (rec.status !== "pending") continue; // failed stays terminal
        const stored = deps.verdicts.get(rec.verdictId);
        if (!stored) {
          logger.warn("eaas anchor pending but verdict missing", {
            verdictId: rec.verdictId,
          });
          continue;
        }
        // M-2: keep remaining budget — resetting to zero on every
        // restart let crash-loops never reach terminal failed.
        engine.armTimer(rec.verdictId, stored, 0);
        n++;
      }
      if (n) logger.info("eaas anchorer resumed pending", { count: n });
    },
  };
}

// Verify-side anchor reads live in lib/verify/find-anchor.ts (180-1);
// re-exported so existing imports keep working.
export type {
  AnchorLookupResult,
  AnchorVerifyResult,
  FindAnchorFn,
} from "../verify/find-anchor";
export { createFindAnchor, createMirrorLogs } from "../verify/find-anchor";
