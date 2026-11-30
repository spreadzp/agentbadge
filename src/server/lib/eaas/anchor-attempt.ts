/** 237-10 N-1..N-7: the eaas anchor-attempt engine (split from
 *  anchor.ts). `failed` is terminal; only the send reschedules. */
import type { Hex } from "viem";
import { encodeFunctionData } from "viem";
import { MEMO_ABI } from "@agentbadge/circle-payments";
import { logger } from "@agentbadge/passport/logger";
import type { AnchorerDeps } from "./anchor";
import { artifactHashOf } from "./anchor";
import { verifyVerdictSignature } from "./verdict";
import type { StoredVerdict } from "./store";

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


/** N-41: lookup deadline — a hang counts as a lookup error. */
const LOOKUP_TIMEOUT_MS = 30_000;
const withDeadline = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) =>
    setTimeout(() => rej(new Error("findAnchor timed out")), ms))]);

export interface EaasAttemptEngine {
  attempt(verdictId: Hex, stored: StoredVerdict): Promise<void>;
  armTimer(verdictId: Hex, stored: StoredVerdict, ms: number): void;
}

export function createEaasAttemptEngine(
  deps: AnchorerDeps,
): EaasAttemptEngine {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  /** F-2 port: per-verdict in-flight coalescing — concurrent triggers
   *  share one send (double onchain memos can't happen in-process). */
  const inflight = new Map<Hex, Promise<void>>();
  /** F-19: generation counter — timers armed by an older chain no-op. */
  const chainGen = new Map<Hex, number>();
  /** N-21: read-RPC failures get their own budget — an outage must not
   *  burn send attempts to "failed" in ~10 minutes. */
  const lookupFails = new Map<Hex, number>();
  const LOOKUP_MAX = 25;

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

  /** Shared failure accounting (send OR lookup error — N-4):
   *  attempts++ → patch → reschedule, or terminal "failed". */
  const failAttempt = (
    verdictId: Hex,
    stored: StoredVerdict,
    rec: { attempts: number },
    err: unknown,
    what: "send" | "lookup",
  ) => {
    const fresh = deps.store.get(verdictId) ?? rec;
    const attempts = fresh.attempts + 1;
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`eaas anchor ${what} failed`, {
      verdictId,
      attempts,
      err: msg,
    });
    try {
      deps.store.patch(verdictId, {
        attempts,
        lastError: `${what}: ${msg}`,
        status: attempts >= deps.retries ? "failed" : "pending",
      });
    } catch (pe) {
      logger.error("eaas anchor failure write failed — chain stopped", {
        verdictId,
        err: pe instanceof Error ? pe.message : String(pe),
      });
      return;
    }
    if (attempts < deps.retries) {
      // F-9: free the in-flight slot BEFORE arming the next timer.
      inflight.delete(verdictId);
      armTimer(verdictId, stored, deps.backoffMs * 2 ** (attempts - 1));
    } else {
      // N-16/N-43: terminal — prune both maps.
      chainGen.delete(verdictId);
      lookupFails.delete(verdictId);
    }
  };

  const doAttempt = async (verdictId: Hex, stored: StoredVerdict) => {
    const rec = deps.store.get(verdictId);
    if (!rec || rec.status === "anchored") return;

    // Heal path: row already carries a confirmed tx — finish it, never
    // resend (covers rows left pending+txHash by pre-fix code).
    if (rec.txHash && rec.blockNumber) {
      deps.store.patch(verdictId, {
        status: "anchored",
        lastError: undefined,
      });
      chainGen.delete(verdictId); // N-26: terminal — prune
      lookupFails.delete(verdictId);
      return;
    }

    // F-4 (N-1): EVERY attempt consults the chain first — a confirmed
    // anchor whose record write failed heals instead of a duplicate
    // memo. N-2: heal only on senderMatch === true — a squatter's
    // earlier memo can't pin their tx as ours (F-5 would lock it in).
    if (deps.findAnchor) {
      let hit: {
        txHash: Hex;
        blockNumber: bigint;
        memoData: Hex;
        senderMatch?: boolean;
      } | null;
      try {
        hit = await withDeadline(deps.findAnchor(rec.memoId), LOOKUP_TIMEOUT_MS);
      } catch (e) {
        // N-4/N-21: a down RPC must not blind-send, but a read outage
        // shouldn't burn send attempts either — separate budget.
        const n = (lookupFails.get(verdictId) ?? 0) + 1;
        lookupFails.set(verdictId, n);
        const msg = e instanceof Error ? e.message : String(e);
        logger.warn("eaas anchor lookup failed", {
          verdictId,
          lookupFails: n,
          err: msg,
        });
        if (n >= LOOKUP_MAX) {
          failAttempt(verdictId, stored, rec, e, "lookup");
          return;
        }
        try {
          deps.store.patch(verdictId, { lastError: `lookup: ${msg}` });
        } catch (pe) {
          logger.error("eaas anchor lookup-error write failed", {
            verdictId,
            err: pe instanceof Error ? pe.message : String(pe),
          });
          return;
        }
        inflight.delete(verdictId); // F-9 ordering
        armTimer(verdictId, stored, Math.max(deps.backoffMs, 30_000));
        return;
      }
      lookupFails.delete(verdictId); // read path healthy again
      if (
        hit &&
        hit.senderMatch === true &&
        hit.memoData.toLowerCase() === rec.artifactHash.toLowerCase()
      ) {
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
        chainGen.delete(verdictId); // N-26: terminal — prune
        lookupFails.delete(verdictId);
        return;
      }
    }

    // N-7 integrity gate — never spend gas on a hash the row doesn't
    // attest or a verdict whose signature doesn't recover. Deterministic
    // → terminal "failed" (retrying can't fix content).
    const issues: string[] = [];
    // N-43: an unhashable artifact fails the GATE — a thrown attempt
    // would leave the row pending with no timer.
    let actualHash: Hex | undefined;
    try {
      actualHash = artifactHashOf(stored.artifact);
    } catch {
      issues.push("artifact not hashable");
    }
    if (actualHash !== undefined && rec.artifactHash !== actualHash) {
      issues.push(
        `anchor row hash ${rec.artifactHash} ≠ artifact ${actualHash}`,
      );
    }
    // N-20: the gate is NOT self-referential — evaluator must be the
    // expected signer AND the signature must recover to it; a
    // re-signed forgery fails the first leg. N-35: a malformed
    // artifact fails the gate, not the attempt (which would leave the
    // row pending with no timer).
    if (
      typeof stored.artifact.evaluator !== "string" ||
      stored.artifact.evaluator.toLowerCase() !==
        deps.expectedEvaluator.toLowerCase()
    ) {
      issues.push(
        `evaluator ${stored.artifact.evaluator} ≠ expected ${deps.expectedEvaluator}`,
      );
    } else if (!verifyVerdictSignature(stored.artifact)) {
      issues.push("verdict signature does not recover");
    }
    // N-38: bind the chain — a verdict signed for another chain by the
    // same key must not anchor here.
    if (
      deps.expectedChainId !== undefined &&
      stored.artifact.chainId !== deps.expectedChainId
    ) {
      issues.push(
        `chainId ${stored.artifact.chainId} ≠ expected ${deps.expectedChainId}`,
      );
    }
    if (issues.length > 0) {
      logger.error("eaas anchor refused: artifact integrity", {
        verdictId,
        issues,
      });
      deps.store.patch(verdictId, {
        status: "failed",
        lastError: `artifact integrity: ${issues.join("; ")}`,
      });
      chainGen.delete(verdictId); // N-26: terminal — prune
      lookupFails.delete(verdictId);
      return;
    }

    // The send is the ONLY step whose failure reschedules — post-confirm
    // work can't resend or regress the row (C-2 class fix).
    let res: { txHash: Hex; blockNumber: bigint };
    try {
      res = await deps.send(
        anchorTxData(deps, stored, rec.memoId, rec.artifactHash),
      );
    } catch (e) {
      failAttempt(verdictId, stored, rec, e, "send");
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
    chainGen.delete(verdictId); // N-16: terminal — prune the map
    lookupFails.delete(verdictId);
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

  return { attempt, armTimer };
}
