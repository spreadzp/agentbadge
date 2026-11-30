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
import { startProcessSweeper } from "../lib/process-runtime/sweeper";
import {
  journalInstancePort,
  type ProcessInstance,
} from "../lib/process-runtime/instance";
import { getDefinition, ensureSupplyChainWorkflow } from "../lib/process-runtime/workflows";
import { resolveExecutor, registerExecutor } from "../lib/process-runtime/executors";
import type { JournalPort } from "../lib/process-runtime/ports";
import type { ExpectedActorLookup } from "../lib/process-runtime/ports-checks";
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
 * R2 H-5: single-runner lock — `pg_try_advisory_lock` on a fixed key
 * over a DEDICATED connection (session-scoped: pooled queries can't
 * hold it; the lock auto-releases when this process dies). Returns
 * true only when THIS process holds the lock.
 */
async function acquireRunnerLock(): Promise<boolean> {
  const url = process.env.DATABASE_URL;
  if (!url) return true; // no Postgres → dev/test posture
  try {
    const { Client } = await import("pg");
    const client = new Client({ connectionString: url });
    await client.connect();
    const r = await client.query<{ got: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS got",
      [0x245_001],
    );
    if (r.rows[0]?.got !== true) {
      await client.end();
      return false;
    }
    client.on("error", (e) =>
      console.warn("[process-runtime] runner-lock connection lost:", e),
    );
    return true; // keep the connection — the lock lives on it
  } catch (e) {
    console.warn("[process-runtime] SINGLE_RUNNER lock probe failed:", e);
    return false; // fail-closed: can't prove single → don't drain
  }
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
    const journal = getDatabase().processJournal as JournalPort;
    // 245-7: SC adapter registers supply-chain.* — HopJobExecutor
    // (chain impl) lands with the e2e slice; settle fails bounded
    // SC_EXECUTOR_UNCONFIGURED until then, never silently.
    registerExecutor(supplyChainExecutorAdapter);
    // 245-9 audit H-1: supply-chain@1.0.0-h<N> resolves on demand —
    // the per-hop factory def registers itself deterministically.
    const resolveWorkflow = (workflowId: string, version: string) => {
      const found = getDefinition(workflowId, version);
      if (found) return found;
      const m = /^1\.0\.0-h(\d+)$/.exec(version);
      return workflowId === "supply-chain" && m
        ? ensureSupplyChainWorkflow(Number(m[1]))
        : undefined;
    };
    const instances = journalInstancePort(journal, resolveWorkflow);
    const sweeperDeps = {
      journal,
      instances,
      resolveWorkflow,
      // 245-6: system.* resolve to built-ins; domain adapters (245-7)
      // register alongside — unresolved stepTypes deny fail-closed.
      resolveExecutor,
      leaseOwner: "sweeper",
      intervalMs: processRuntime.sweepIntervalMs,
      executorTimeoutMs: processRuntime.executorTimeoutMs,
      // R2 H-5: leaseMs derives from executorTimeout + check budget
      // inside dispatch; the env timeout alone can't pin it short.
      // R2 H-1: wallet identity pins to the deployment chain — an
      // eip155 ref on a foreign chain is a different actor.
      runtimeChainId: processRuntime.chainId,
      // R2 H-1: the expected actor for any step is the instance
      // initiator — the recorded starter is the only authorized
      // wallet set (v1 single-actor posture; per-step role binding
      // lands with the 244 gate model). No initiator → "none"
      // (fail-closed, nobody may act).
      expectedActor: ((_command: unknown, ctx: { instance?: ProcessInstance }) =>
        ctx.instance?.initiator
          ? { kind: "actor" as const, actor: ctx.instance.initiator }
          : { kind: "none" as const }) as ExpectedActorLookup,
      // 245-9 audit M-11: sweeper start is fail-closed — enabled must
      // be an explicit true, never just "the deps got built".
      enabled: true,
      // ShipmentDeps: ledger now, chain executor when wired — domain
      // deps ride the open deps record (adapters narrow at boundary).
      shipment: { ledger: getDatabase().econLedger },
    };
    // R2 H-5: single-runner posture — when flagged, the sweeper must
    // hold the Postgres advisory lock or refuse to start (no silent
    // second drainer). Absent flag → multi-replica fencing posture.
    if (processRuntime.singleRunner) {
      void acquireRunnerLock().then((ok) => {
        if (ok) {
          startProcessSweeper(sweeperDeps);
        } else {
          console.warn(
            "[process-runtime] SINGLE_RUNNER: advisory lock held elsewhere — sweeper NOT started",
          );
        }
      });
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
