/**
 * SLICE-282-4 (EPIC-282): refund enrichment worker — timer wrapper over
 * lib/refund-enrichment.ts (pull-flow step 10).
 *
 * Drains `needs_enrichment` refund_records into `pending` (the existing
 * manual-ops queue) using chain evidence; NEVER sends money (C12).
 * Timer pattern mirrors receipt-pull-sweeper.ts: env gate, first tick
 * +30s, jitter. Self-gates on REFUND_ENRICHMENT_ENABLED (default on)
 * and DATABASE_ENABLED — the in-memory store is dev-only.
 */

import { logger } from "@agentbadge/passport/logger";
import type { RefundRecordStore } from "@agentbadge/database";
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";

import { getConfig } from "../../config/env";
import { getDatabase } from "../lib/database";
import {
  publicClient as venuePublicClient,
  resolveVenueNetwork,
} from "../lib/venue/chain";
import {
  AUTH_USED_EVENT,
  enrichRefundRecords,
  type EnrichmentDeps,
} from "../lib/refund-enrichment";
import { econLedgerOrNull } from "../lib/econ-ledger/emit";
import { fulfillmentEvidence } from "../lib/x402-receipt/pull-helpers";

export {
  enrichRefundRecords,
  type EnrichmentDeps,
  type EnrichmentResult,
} from "../lib/refund-enrichment";

/** viem not-found error classes — authoritative absence, everything
 *  else (transport, timeout, decode) is typed UNAVAILABLE upstream. */
function isChainNotFound(err: unknown): boolean {
  return (
    err instanceof TransactionNotFoundError ||
    err instanceof TransactionReceiptNotFoundError
  );
}

let workerTimer: ReturnType<typeof setTimeout> | null = null;
let workerGen = 0;

const DEFAULT_INTERVAL_MS = 60_000;
const FIRST_TICK_MS = 30_000;
const JITTER_MS = 15_000;

function defaultDeps(): EnrichmentDeps {
  const net = resolveVenueNetwork();
  const pub = venuePublicClient(net);
  const usdc = net.chain.usdc;
  // arc-audit C2: the decoded payee must equal THIS seller's treasury,
  // else any transfer to a third party enriches a debt we never owed.
  const payTo =
    getConfig().marketplace?.treasury ?? process.env.X402_PAY_TO ?? "";
  // arc-audit M4 + dogfood F4: bounded getLogs — non-archive RPCs
  // (blockdaemon) hard-cap a range at 100k blocks and prune beyond;
  // fromBlock=0 fails the whole tick. Default = latest - LOOKBACK
  // under the cap; REFUND_ENRICHMENT_FROM_BLOCK pins a floor manually.
  const lookback = BigInt(
    process.env.REFUND_ENRICHMENT_LOOKBACK_BLOCKS ?? "90000",
  );
  const fromBlock = process.env.REFUND_ENRICHMENT_FROM_BLOCK
    ? BigInt(process.env.REFUND_ENRICHMENT_FROM_BLOCK)
    : undefined;
  return {
    usdcAddress: usdc,
    payTo,
    ...(fromBlock !== undefined ? { fromBlock } : {}),
    usageRecords: getDatabase().payments.usageRecords,
    fulfillmentOutcome: async (ur) => {
      const ledger = econLedgerOrNull();
      if (!ledger) return "UNAVAILABLE";
      return (await fulfillmentEvidence(ledger, ur)).outcome;
    },
    // D-282-CN-6: only an authoritative not-found maps to null —
    // transport/RPC errors throw and are typed UNAVAILABLE per row
    // (retried next tick), never compressed into anomaly evidence.
    getTransaction: async (hash) => {
      try {
        const tx = await pub.getTransaction({ hash });
        return { input: tx.input, to: tx.to };
      } catch (err) {
        if (isChainNotFound(err)) return null; // not a tx — eip-3009 path
        throw err;
      }
    },
    getReceiptStatus: async (hash) => {
      try {
        const r = await pub.getTransactionReceipt({ hash });
        return r?.status ?? null;
      } catch (err) {
        if (isChainNotFound(err)) return null; // pending/unknown — transient
        throw err;
      }
    },
    getAuthUsedLogs: async (authorizer, nonce, from) => {
      const latest = await pub.getBlockNumber();
      const logs = await pub.getLogs({
        address: usdc as `0x${string}`,
        event: AUTH_USED_EVENT,
        args: {
          authorizer: authorizer as `0x${string}`,
          nonce: nonce as `0x${string}`,
        },
        fromBlock:
          from ?? (latest > lookback ? latest - lookback : 0n),
        toBlock: "latest",
      });
      return logs.map((l) => l.transactionHash);
    },
  };
}

export function startRefundEnrichmentWorker(opts?: {
  intervalMs?: number;
  deps?: EnrichmentDeps;
  store?: RefundRecordStore;
}): void {
  if (process.env.REFUND_ENRICHMENT_ENABLED === "false") {
    logger.info(
      "Refund enrichment worker disabled (REFUND_ENRICHMENT_ENABLED=false)",
    );
    return;
  }
  if (!(getConfig().database?.enabled ?? false)) {
    logger.info(
      "Refund enrichment worker skipped — DATABASE_ENABLED off (in-memory store)",
    );
    return;
  }
  let deps = opts?.deps;
  if (!deps) {
    try {
      deps = defaultDeps();
    } catch (e) {
      logger.warn("Refund enrichment worker skipped — chain deps failed", {
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
  }
  if (workerTimer) {
    logger.warn("Refund enrichment worker already running");
    return;
  }
  const interval =
    opts?.intervalMs ??
    (Number(process.env.REFUND_ENRICHMENT_INTERVAL_MS) ||
      DEFAULT_INTERVAL_MS);
  const storeRef = () =>
    opts?.store ?? getDatabase().receiptPull.refundRecords;
  logger.info("Refund enrichment worker started", { intervalMs: interval });
  workerGen += 1;
  const gen = workerGen;
  const tick = async () => {
    try {
      const r = await enrichRefundRecords(storeRef(), deps);
      if (r.enriched > 0 || r.anomalies > 0) {
        logger.info("refund-enrichment tick", { ...r });
      }
    } catch (err) {
      logger.error("refund-enrichment tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (gen === workerGen) {
        workerTimer = setTimeout(
          () => void tick(),
          interval + Math.floor(Math.random() * JITTER_MS),
        );
        workerTimer.unref();
      }
    }
  };
  workerTimer = setTimeout(() => void tick(), FIRST_TICK_MS);
  workerTimer.unref();
}

export function stopRefundEnrichmentWorker(): void {
  workerGen += 1;
  if (workerTimer) {
    clearTimeout(workerTimer);
    workerTimer = null;
  }
}
