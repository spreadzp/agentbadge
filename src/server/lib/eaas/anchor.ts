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

import { encodeFunctionData } from "viem";
import type { Account, Chain, Hex } from "viem";
import { MEMO_ABI, memoIdFor } from "@agentbadge/circle-payments";
import { logger } from "@agentbadge/passport/logger";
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
  /** 237-10 F-4: chain lookup before a retry send — heals a
   *  confirmed-but-unrecorded anchor instead of a duplicate memo. */
  findAnchor?: (memoId: Hex) => Promise<{
    txHash: Hex;
    blockNumber: bigint;
    memoData: Hex;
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

function anchorTxData(
  deps: AnchorerDeps,
  stored: StoredVerdict,
  memoId: Hex,
  artifactHash: Hex,
): { to: `0x${string}`; data: Hex } {
  const target = (stored.consumerWallet ??
    deps.selfAddress) as `0x${string}`;
  const data = encodeFunctionData({
    abi: MEMO_ABI,
    functionName: "memo",
    args: [target, "0x", memoId, artifactHash],
  });
  return { to: deps.memo, data };
}

export function createAnchorer(deps: AnchorerDeps): VerdictAnchorer {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  /** F-2 port: per-verdict in-flight coalescing — concurrent triggers
   *  share one send (double onchain memos can't happen in-process). */
  const inflight = new Map<Hex, Promise<void>>();
  /** F-19: generation counter — timers armed by an older chain no-op. */
  const chainGen = new Map<Hex, number>();
  const armTimer = (verdictId: Hex, stored: StoredVerdict, ms: number) => {
    const gen = (chainGen.get(verdictId) ?? 0) + 1;
    chainGen.set(verdictId, gen);
    schedule(
      () =>
        void (chainGen.get(verdictId) === gen &&
          attempt(verdictId, stored).catch((e) =>
            logger.error("eaas anchor attempt crashed", {
              verdictId,
              err: e instanceof Error ? e.message : String(e),
            }),
          )),
      ms,
    );
  };

  const doAttempt = async (verdictId: Hex, stored: StoredVerdict) => {
    const rec = deps.store.get(verdictId);
    if (!rec || rec.status === "anchored") return;

    // Heal path: row already carries a confirmed tx — finish it, never
    // resend (covers rows left pending+txHash by pre-fix code).
    if (rec.txHash && rec.blockNumber) {
      deps.store.patch(verdictId, { status: "anchored", lastError: undefined });
      return;
    }

    // F-4: a retry consults the chain first — a confirmed anchor whose
    // record write failed heals instead of duplicating the memo.
    if (rec.attempts > 0 && deps.findAnchor) {
      try {
        const hit = await deps.findAnchor(rec.memoId);
        if (hit && hit.memoData.toLowerCase() === rec.artifactHash.toLowerCase()) {
          deps.store.patch(verdictId, {
            status: "anchored",
            txHash: hit.txHash,
            blockNumber: hit.blockNumber.toString(),
            lastError: undefined,
          });
          logger.info("eaas anchor healed from chain", {
            verdictId,
            txHash: hit.txHash,
          });
          return;
        }
      } catch {
        /* lookup down → fall through to the send path */
      }
    }

    // The send is the ONLY step whose failure reschedules — post-confirm
    // work can't resend or regress the row (C-2 class fix).
    let res: { txHash: Hex; blockNumber: bigint };
    try {
      res = await deps.send(
        anchorTxData(deps, stored, rec.memoId, rec.artifactHash),
      );
    } catch (e) {
      const fresh = deps.store.get(verdictId) ?? rec; // post-await re-read
      const attempts = fresh.attempts + 1;
      const msg = e instanceof Error ? e.message : String(e);
      logger.warn("eaas anchor attempt failed", { verdictId, attempts, err: msg });
      try {
        deps.store.patch(verdictId, {
          attempts,
          lastError: msg,
          status: attempts >= deps.retries ? "failed" : "pending",
        });
      } catch (pe) {
        logger.error("eaas anchor failure write failed — chain stopped", {
          verdictId,
          err: pe instanceof Error ? pe.message : String(pe),
        });
        return; // F-7: loud stop — never reschedule on a broken store
      }
      if (attempts < deps.retries) {
        // F-9: free the in-flight slot BEFORE arming the next timer —
        // a sync/microtask scheduler must not swallow the retry.
        inflight.delete(verdictId);
        armTimer(verdictId, stored, deps.backoffMs * 2 ** (attempts - 1));
      }
      return;
    }

    // Confirmed onchain — the record write is NOT reschedulable; a lost
    // row is reconstructed via put (patch would throw on missing).
    try {
      deps.store.put({
        ...rec,
        status: "anchored",
        attempts: rec.attempts + 1,
        txHash: res.txHash,
        blockNumber: res.blockNumber.toString(),
        lastError: undefined,
      });
    } catch (pe) {
      logger.error(
        "eaas anchor confirmed but record write failed — manual repair required",
        {
          verdictId,
          txHash: res.txHash,
          blockNumber: res.blockNumber.toString(),
          err: pe instanceof Error ? pe.message : String(pe),
        },
      );
      return;
    }
    logger.info("eaas verdict anchored", { verdictId, txHash: res.txHash });
  };

  const attempt = (verdictId: Hex, stored: StoredVerdict): Promise<void> => {
    const running = inflight.get(verdictId);
    if (running) return running;
    const p = doAttempt(verdictId, stored).finally(() => {
      if (inflight.get(verdictId) === p) inflight.delete(verdictId);
    });
    inflight.set(verdictId, p);
    return p;
  };

  return {
    enqueue(stored) {
      const verdictId = stored.artifact.verdictId;
      // first-write-wins: an existing row owns the job — pending (in
      // flight), anchored (done), or failed (terminal record).
      if (deps.store.get(verdictId)) return;
      const memoId = verdictMemoId(verdictId);
      deps.store.put({
        verdictId,
        memoId,
        artifactHash: artifactHashOf(stored.artifact),
        status: "pending",
        attempts: 0,
      });
      armTimer(verdictId, stored, 0);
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
        armTimer(rec.verdictId, stored, 0);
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
export { createFindAnchor } from "../verify/find-anchor";
