// EPIC-140 (SLICE-140-9): background jobs + error handler extracted from index.ts.
// startBackgroundJobs: env-gated HCS cache rebuilds + escrow reconciler sweeper.
// wireErrorHandler: app.onError → captureError + structured 500.

import type { Hono } from "hono";
import {
  startBackgroundRebuild,
  a2aStartBackgroundRebuild as startA2ACacheRebuild,
  marketStartBackgroundRebuild as startMarketCacheRebuild,
} from "@agentbadge/passport";
import { startEscrowReconciler } from "../services/escrow-reconciler";
import { startBountyLeaseSweeper } from "../services/bounty-lease-sweeper";
import { startRequestInboxNotifier } from "../services/request-inbox-notifier";
import { startBountyQaRunner } from "../services/bounty-qa-runner";
import { startUsdcPaymentMonitor } from "../services/usdc-payment-monitor";
import { startUsdcReconciliation } from "../services/usdc-reconciliation";
import { startIdentitySweeper } from "../services/identity-sweeper";
import { startKnowledgeOverdueSweeper } from "../services/knowledge-overdue-sweeper";
import { startVenueBillingSweeper } from "../lib/venue/billing";
import { startBoardOutboxDispatcher } from "../lib/board/dispatch";
import {
  startProcessSweeper,
  stopProcessSweeper,
} from "../lib/process-runtime/sweeper";
import { registerExecutor } from "../lib/process-runtime/executors";
import { buildRuntimeDispatchDeps } from "./process-runtime-deps";
import "../lib/process-runtime/steps"; // 245-6: registers system.* executors
import { supplyChainExecutorAdapter } from "../lib/process-runtime/adapters/supply-chain";
import { startAiWorker } from "../lib/ai/worker-service";
import { startWebhookWorker } from "../lib/webhooks/worker";
import { wireAiIntake } from "../lib/ai/intake";
import { wireAiFeedback } from "../lib/ai/feedback-intake";
import { startArchiveWorkers } from "./archive-workers";
import { startDbHealthWatchdog } from "../services/db-health-watchdog";
import { getDatabase } from "../lib/database";
import { getConfig } from "../../config/env";
import { captureError } from "../lib/sentry";
import { passportChainEnabled } from "../lib/passport-chain-gate";
import { ErrorCodes } from "../lib/error-codes";
import { errorResponse } from "../lib/error-response";

// Resilience (2026-10-26 outage): a dead/unreachable database must never
// take the whole process down — Prisma Postgres planLimitReached (P6003)
// turned a marker-read rejection into a Bun exit-1 crash loop and ~20h of
// downtime. Registered at module scope so the guards are active before
// boot-time store hydration runs (wireErrorHandler below is called late).
// DB-facing stores degrade to in-memory mirrors; errors surface loudly,
// they do not kill the server.
process.on("unhandledRejection", (reason: unknown) => {
  console.error("[process] unhandled rejection:", reason);
  captureError(reason instanceof Error ? reason : new Error(String(reason)));
});
process.on("uncaughtException", (err: Error) => {
  console.error("[process] uncaught exception:", err);
  captureError(err);
});

/**
 * R2 H-5 + R3 M-3 + R4 M-3: single-runner lock — `pg_try_advisory_lock`
 * on a fixed key over a DEDICATED connection (session-scoped: pooled
 * queries can't hold it; the lock auto-releases when this process
 * dies). Liveness is watched with a QUERY-TIMEOUT-bounded probe — a
 * hung connection used to never report. `lost` resolves the moment
 * the lock drops so the caller can stop draining and re-acquire.
 */
async function holdRunnerLock(): Promise<{
  held: boolean;
  lost: Promise<void>;
}> {
  const url = process.env.DATABASE_URL;
  // Fail-closed (R3 M-3): without Postgres there is no lock to
  // hold — claiming "single" on a shared deployment would be a lie.
  if (!url) return { held: false, lost: Promise.resolve() };
  const { Client } = await import("pg");
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    // A hung probe must report as lost, not wait forever (R4 M-3).
    query_timeout: 15_000,
  });
  try {
    await client.connect();
    const r = await client.query<{ got: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS got",
      [0x245_001],
    );
    if (r.rows[0]?.got !== true) {
      await client.end();
      return { held: false, lost: Promise.resolve() };
    }
  } catch (e) {
    try {
      await client.end();
    } catch {
      /* connection already dead */
    }
    console.warn("[process-runtime] SINGLE_RUNNER lock probe failed:", e);
    return { held: false, lost: Promise.resolve() };
  }
  let resolveLost!: () => void;
  const lost = new Promise<void>((r) => {
    resolveLost = r;
  });
  let lostFired = false;
  const lostOnce = (why: string) => {
    if (lostFired) return;
    lostFired = true;
    clearInterval(probe);
    console.warn(`[process-runtime] runner-lock lost (${why})`);
    try {
      void client.end();
    } catch {
      /* already dead */
    }
    resolveLost();
  };
  // A dead connection drops the advisory lock server-side — probe
  // and hand off instead of draining without the guard (R3 M-3).
  const probe = setInterval(() => {
    client.query("SELECT 1").catch(() => lostOnce("probe failed"));
  }, 30_000);
  if (typeof probe.unref === "function") probe.unref();
  client.on("error", (e) => lostOnce(e.message));
  return { held: true, lost };
}

/**
 * Single-runner supervision (R4 audit M-3): hold the advisory lock
 * while it is available, drain only while held, and RE-ACQUIRE after
 * a loss — a dead holder used to leave this replica idle until
 * restart. Jittered backoff keeps standbys from stampeding the lock
 * when a holder dies. An in-flight tick may still drain briefly
 * post-loss — bounded by per-row claim CAS (a second holder can
 * never share a lease token), documented residual.
 */
function superviseRunnerLock(
  deps: Parameters<typeof startProcessSweeper>[0],
): void {
  const sleep = (ms: number) =>
    new Promise((r) => setTimeout(r, ms));
  void (async () => {
    for (;;) {
      const h = await holdRunnerLock();
      if (!h.held) {
        // Someone else runs the sweeper — stand by and retry.
        await sleep(15_000 + Math.random() * 15_000);
        continue;
      }
      startProcessSweeper(deps);
      await h.lost;
      console.warn(
        "[process-runtime] SINGLE_RUNNER: advisory lock lost — stopping sweeper, re-acquiring",
      );
      await stopProcessSweeper();
      await sleep(5_000 + Math.random() * 10_000);
    }
  })().catch((e) => {
    console.error("[process-runtime] runner-lock supervision died:", e);
  });
}

// Rebuild directory/A2A/market caches from HCS in background (SLICE-7-2:
// graceful degradation — server starts immediately with empty cache, rebuilds
// in background with retries). Escrow reconciler sweeper is config-gated (SLICE-84-2).
export function startBackgroundJobs(): void {
  // SLICE-169-9: HCS cache rebuilds are Hedera-chain — skip entirely when
  // PASSPORT_CHAIN_ENABLED is off so no chain module is ever imported.
  if (passportChainEnabled()) {
    const directoryTopicId = process.env.DIRECTORY_TOPIC_ID;
    if (directoryTopicId) {
      startBackgroundRebuild(directoryTopicId, { incremental: true });
    }

    const a2aTopicId = process.env.A2A_TOPIC_ID;
    if (a2aTopicId) {
      startA2ACacheRebuild(a2aTopicId, { incremental: true });
    }

    const marketTopicId = process.env.MARKET_TOPIC_ID;
    if (marketTopicId) {
      startMarketCacheRebuild(marketTopicId, { incremental: true });
    }
  }

  startEscrowReconciler();
  // 197-7: bounty lease sweeper (expired lease → reject → reopen).
  // Self-gates on BOUNTY_SWEEPER_ENABLED (default on).
  startBountyLeaseSweeper();
  startRequestInboxNotifier(); // 252-3: hourly TG digest, no-op without creds
  // 197-9: QA runner (untrusted sha → isolated build/test/lint).
  // Explicit opt-in only: BOUNTY_QA_RUNNER_ENABLED=true.
  startBountyQaRunner();

  // 199-13 D-199-7: ChainTxOutbox dispatcher — drains pending rows and
  // ships the chain leg (createJob/setProvider+fund/submit/complete/
  // reject/claimRefund/giveFeedback) as the ops signer. Self-gates on
  // ERC8183_REF_ADDRESS + BOARD_DISPATCHER_ENABLED (default on).
  startBoardOutboxDispatcher();

  // 245-5 D-245-Q7: process-runtime sweeper — due wakeups + lease
  // recovery against the execution journal. Only when
  // PROCESS_RUNTIME_ENABLED (config section absent → full bypass).
  const processRuntime = getConfig().processRuntime;
  if (processRuntime?.enabled) {
    // 245-7: SC adapter registers supply-chain.* — HopJobExecutor
    // (chain impl) lands with the e2e slice; settle fails bounded
    // SC_EXECUTOR_UNCONFIGURED until then, never silently.
    registerExecutor(supplyChainExecutorAdapter);
    // R3 H-5: the whole dep set is one builder — sweeper, ops retry
    // and any future dispatch caller share the seams (expectedActor
    // initiator-bound, authenticateActor fail-closed, executorDeps
    // narrowed to {shipment}).
    const sweeperDeps = {
      ...buildRuntimeDispatchDeps(),
      leaseOwner: "sweeper",
      intervalMs: processRuntime.sweepIntervalMs,
      // 245-9 audit M-11: sweeper start is fail-closed — enabled must
      // be an explicit true, never just "the deps got built".
      enabled: true,
    };
    // R2 H-5 + R3 M-3 + R4 M-3: single-runner posture — when flagged,
    // the sweeper drains only while this replica holds the advisory
    // lock, and the supervisor RE-ACQUIRES after a loss so a dead
    // holder hands off instead of idling forever.
    if (processRuntime.singleRunner) {
      superviseRunnerLock(sweeperDeps);
    } else {
      startProcessSweeper(sweeperDeps);
    }
  }

  // 232-1 D-232-8: AiJob outbox worker — drains queued LLM jobs into
  // append-only AiRun rows (fail-open). Self-gates on
  // AI_AUTOMATION_ENABLED + AI_WORKER_ENABLED (default on when the
  // ai env section is present).
  startAiWorker();
  // 232-2 E1/E2: intake hook + classification/summary runners —
  // enqueues AiJobs on committed interaction requests when the
  // scenario's declared policy mode ≠ off. Inert under the kill-switch.
  wireAiIntake();
  // 232-6 E5: feedback/review received|submitted hooks →
  // feedback_extract AiJobs; extracted items surface in the review
  // center as advisory suggestions (never auto-created records).
  wireAiFeedback();

  // 233-4 D-233-5: webhook outbox worker — signed POSTs to
  // callback_url on terminal request transitions. Self-gates on
  // WEBHOOK_WORKER_ENABLED (default on); WEBHOOK_SIGNING_SECRET signs.
  startWebhookWorker();

  // 153-5: daily venue subscription sweep (active→grace→expired) —
  // env-gated with the venue feature flag + ARC_BV_SWEEPER_ENABLED.
  if (process.env.ARC_VENUE_ENABLED === "true") {
    startVenueBillingSweeper();
  }

  // 222-3: USDC on-chain payment monitor — explicit opt-in via
  // USDC_MONITOR_ENABLED + ARC_RPC_URL; off = zero behavior change.
  startUsdcPaymentMonitor();
  startUsdcReconciliation();

  // 225 (round-3 F-4): identity entitlement sweeper — expire,
  // activate CONFIRMED-payment grants, revoke reversed payments.
  // Self-gates on IDENTITY_SWEEPER_ENABLED (default on).
  startIdentitySweeper();

  // 264-13: knowledge gap overdue sweeper — durable breach rows +
  // knowledge.gap_overdue emits (kill-safe via emittedAt=null
  // catch-up). Self-gates on KNOWLEDGE_OVERDUE_SWEEPER_ENABLED.
  startKnowledgeOverdueSweeper();

  // 217-8/217-9: TG archive workers (daily digest + weekly rollup doc).
  // Self-gates on DATABASE_ENABLED + TG creds; logs skip-reason.
  startArchiveWorkers({
    events: getDatabase().events,
    db: getDatabase(),
    databaseEnabled: getConfig().database?.enabled ?? false,
  });

  // DB health watchdog — probes db.health() every 30s and sends a TG
  // alert on the down-transition (pg-vm OOM early-warning) + recovery.
  // Self-gates on DATABASE_ENABLED + DB_HEALTH_WATCHDOG_ENABLED;
  // transitions are logged when TG creds are absent.
  startDbHealthWatchdog({
    health: () => getDatabase().health(),
    databaseEnabled: getConfig().database?.enabled ?? false,
  });
}

// Capture unhandled errors from routes
export function wireErrorHandler(app: Hono): void {
  app.onError((err, c) => {
    console.error("[onError]", c.req.method, c.req.path, err);
    captureError(err, {
      tags: { path: c.req.path, method: c.req.method },
    });
    return errorResponse(c, 500, ErrorCodes.INTERNAL_ERROR, "Internal server error");
  });
}
