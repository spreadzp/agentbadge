/**
 * SLICE-282-2 (EPIC-282): receipt-pull GC sweeper.
 *
 * Terminal verified rows (committed/refused) live until expiresAtMs
 * (retention C2); stuck pending rows die at the same horizon. Pull sig
 * rows are lazy-deleted on read AND swept here. Timer pattern mirrors
 * knowledge-overdue-sweeper.ts: env gate, first tick +30s, jitter.
 * Self-gates on RECEIPT_PULL_SWEEPER_ENABLED (default on) and requires
 * a DB-backed receiptPull store (in-memory is dev-only, sweeping is
 * harmless but pointless).
 */
import type { ReceiptPullStores } from "@agentbadge/database";
import { logger } from "@agentbadge/passport/logger";

import { getDatabase } from "../lib/database";

let sweeperTimer: ReturnType<typeof setTimeout> | null = null;
let sweeperGen = 0;

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_TICK_MS = 30_000;
const JITTER_MS = 30_000;

export async function sweepReceiptPull(
  stores: ReceiptPullStores = getDatabase().receiptPull,
): Promise<{
  verifiedDeleted: number;
  sigsDeleted: number;
}> {
  const now = Date.now();
  const expired = await stores.verifiedPayments.listExpired(now);
  for (const row of expired) {
    await stores.verifiedPayments.delete(row.id);
  }
  const sigsDeleted = await stores.pullSigs.deleteExpired(now);
  return { verifiedDeleted: expired.length, sigsDeleted };
}

export function startReceiptPullSweeper(opts?: {
  intervalMs?: number;
}): void {
  const enabled = process.env.RECEIPT_PULL_SWEEPER_ENABLED !== "false";
  if (!enabled) {
    logger.info(
      "Receipt-pull sweeper disabled (RECEIPT_PULL_SWEEPER_ENABLED=false)",
    );
    return;
  }
  if (sweeperTimer) {
    logger.warn("Receipt-pull sweeper already running");
    return;
  }
  const baseInterval =
    opts?.intervalMs ??
    (Number(process.env.RECEIPT_PULL_SWEEP_INTERVAL_MS) ||
      DEFAULT_INTERVAL_MS);
  logger.info("Receipt-pull sweeper started", { intervalMs: baseInterval });
  sweeperGen += 1;
  const gen = sweeperGen;
  const tick = async () => {
    try {
      const r = await sweepReceiptPull();
      if (r.verifiedDeleted > 0 || r.sigsDeleted > 0) {
        logger.info("receipt-pull sweep", r);
      }
    } catch (err) {
      logger.error("receipt-pull sweep failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (gen === sweeperGen) {
        sweeperTimer = setTimeout(
          () => void tick(),
          baseInterval + Math.floor(Math.random() * JITTER_MS),
        );
        sweeperTimer.unref();
      }
    }
  };
  sweeperTimer = setTimeout(() => void tick(), FIRST_TICK_MS);
  sweeperTimer.unref();
}

export function stopReceiptPullSweeper(): void {
  sweeperGen += 1;
  if (sweeperTimer) {
    clearTimeout(sweeperTimer);
    sweeperTimer = null;
  }
}
