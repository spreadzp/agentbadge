// EPIC-154: EaaS wiring — verdict API (154-2), external-job eval
// (154-3), memo anchoring (154-4), billing (154-5), feeds (154-6).
// Mounted after wireCirclePayments; gated on ARC_EAAS_ENABLED —
// no payment rail = nothing mounts (fail closed).

import type { Hono } from "hono";
import { logger } from "@agentbadge/passport/logger";
import { createErc8183 } from "@agentbadge/circle-payments";
import { getConfig } from "../../config/env";
import { arcChainFor } from "../lib/marketplace/chain";
import { createVerdictSigner } from "../lib/eaas/verdict";
import { getVerdictStore } from "../lib/eaas/store";
import { getDatabase } from "../lib/database";
import { pickAnchorStore, pickContractStore, pickEvalStore, pickRequestStore, pickSubscriptionStore } from "../lib/eaas/db-stores";
import { POLICY_REGISTRY } from "../lib/eaas/policies";
import { createContractRegistry } from "../lib/eaas/contracts";
import { createAnchorer, createFindAnchor, createJsonAnchorStore, createMirrorLogs, mkEoaSend } from "../lib/eaas/anchor";
import { wireAnchoring } from "../lib/eaas/anchor-wire";
import { setupVerdictChain } from "../lib/eaas/chain-wire";
import { createSignerDownNotifier } from "../lib/eaas/signer-alerts";
import { createEaasRoutes } from "../routes/eaas/eaas-api";
import { createEaasJobsRoutes } from "../routes/eaas/eaas-jobs-api";
import { createEaasBillingRoutes } from "../routes/eaas/eaas-billing-api";
import { createEaasFeedsRoutes } from "../routes/eaas/eaas-feeds-api";
import { createVerifyRoutes } from "../routes/verify/verify-api";
import { createVerifyPageRoutes } from "../routes/verify/verify-page";
import type { EaasAsyncDeps } from "../lib/eaas/requests";
import { createEaasMetrics } from "../lib/eaas/metrics";
import { checkAccess } from "../middleware/agent-auth";
import { resolveAccessPassMinter } from "../lib/access-pass-minter";
import type { EaasQuotaDeps } from "../lib/eaas/subscription";
import { resolveVenueNetwork, publicClient } from "../lib/venue/chain";
import type { CirclePaymentsRuntime } from "../lib/circle-payments";
import { createEaasRefundStack } from "../lib/eaas/refund";
import { keyWallet, opsKey, resolveSettleAuthority, warnKeyOverlap } from "../lib/eaas/keys";
import { mountEaasPayerBinding } from "../lib/eaas/payer-binding";
import { mountVerifySurface } from "./eaas-verify";

export function wireEaas(
  app: Hono,
  deps: { circleRuntime?: CirclePaymentsRuntime },
): void {
  const cfg = getConfig().eaas;
  const db = getDatabase();
  // 180-5: read-only verify surface is public regardless of the paid-issue flag.
  if (!cfg?.enabled) return mountVerifySurface(app);

  // bstock section optional — verdict chainId follows ARC network, default testnet.
  const chainId = arcChainFor(
    getConfig().bstock?.arcNetwork ?? "eip155:5042002",
  ).id;
  const signer = createVerdictSigner(cfg.signerKey, chainId);
  const store = getVerdictStore();

  if (!deps.circleRuntime) {
    // No payment rail → the paid POST would silently bypass billing.
    // Fail closed: mount nothing rather than expose free verdicts.
    logger.warn("EaaS enabled but circle payments disabled — verdict API NOT mounted");
    return;
  }

  // EPIC-173 authority split: settle wallet = money (escrow complete/reject
  // on external jobs); ops wallet signs non-money writes — anchors,
  // head-flush, ERC-8004 feedback.
  warnKeyOverlap();
  const net = resolveVenueNetwork();
  const chain = arcChainFor(getConfig().bstock?.arcNetwork ?? net.chain.caip2);
  const read = publicClient(net);
  // SLICE-173-2: backend socket → money key lives in the signer service;
  // this process only holds a SocketSigner client (no key material).
  const settle = resolveSettleAuthority(chain, net.chain.rpcUrl);
  const ops = keyWallet(opsKey(), chain, net.chain.rpcUrl);
  // Shared send seam — anchorer (154-4) and chain flusher (172-3) — ops authority.
  const eoaSend =
    ops.wallet && ops.account
      ? mkEoaSend({ wallet: ops.wallet, account: ops.account, read, chain })
      : undefined;
  // ─── SLICE-154-4: onchain memo anchoring ───────────────────────
  let anchorer: ReturnType<typeof createAnchorer> | undefined;
  let anchorStore: ReturnType<typeof createJsonAnchorStore> | undefined;
  if (cfg.memoAnchor && ops.wallet && ops.account) {
    anchorStore = pickAnchorStore(db);
    anchorer = wireAnchoring({
      anchorStore, verdicts: store, memo: net.memo,
      opsAddress: ops.account.address, send: eoaSend!,
      expectedEvaluator: signer.address as `0x${string}`, chainId,
      retries: cfg.anchorRetries, read: read as never });
    anchorer.resumePending();
  } else if (cfg.memoAnchor) {
    logger.warn(
      "EaaS memo anchoring ON but no ops key (ARC_OPS_KEY) — anchors disabled",
    );
  }
  // ─── SLICE-172-2/3: verdict hash-chain — appends + head-anchor flush ──
  const chainService = setupVerdictChain({
    enabled: cfg.chainEnabled,
    flushMs: cfg.chainFlushMs,
    retries: cfg.anchorRetries,
    memo: net.memo,
    send: eoaSend,
    selfAddress: ops.account?.address,
  });
  // Public verify reads the memo by memoId. M-7: expectedSender pins
  // OUR sender (squatter's earlier log can't shadow); N-18: mirror first.
  const findAnchor = createFindAnchor({
    read: read as never,
    memo: net.memo,
    ...(ops.account ? { expectedSender: ops.account.address } : {}),
    mirrorLogs: createMirrorLogs(
      process.env.ARC_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com" ),
    lookbackBlocks: 20_000n, // N-28: bound the RPC fallback
  });

  // ─── SLICE-154-5: billing tiers — CLASS_EAAS pass + quota store ─
  const subStore = pickSubscriptionStore(db);
  const quota: EaasQuotaDeps = {
    store: subStore,
    tiers: cfg.tierQuotas,
    hasAccess: checkAccess,
  };

  // ─── SLICE-154-6: async delivery + feeds ───────────────────────
  const requestStore = pickRequestStore(db);
  const metrics = createEaasMetrics();
  const asyncDeps: EaasAsyncDeps = {
    store: requestStore,
    metrics,
    webhook: { secret: cfg.webhookSecret },
    timeoutSec: cfg.asyncTimeoutSec,
  };

  // EPIC-171: payer-binding on paid paths BEFORE route mounting.
  const paymentFor = mountEaasPayerBinding(app, deps.circleRuntime,
    getConfig().circlePayments?.sellerAddress ?? "");

  app.route(
    "/",
    createEaasFeedsRoutes({
      store,
      requests: requestStore,
      metrics,
      rateRpm: cfg.rateRpm,
      subscriptions: subStore,
      ...(anchorStore ? { anchors: anchorStore } : {}),
      ...(chainService
        ? { chain: chainService, chainId, explorerTx: net.explorerTx }
        : {}),
    }),
  );

  // ─── SLICE-180-1/2: verify facade — /api/verify/:id + /verify page ──
  const verifyDeps = {
    store,
    rateRpm: cfg.rateRpm,
    ...(anchorStore ? { anchors: anchorStore } : {}),
    explorerTx: net.explorerTx,
    ...(chainService ? { chain: chainService, chainId } : {}),
  };
  app.route("/", createVerifyRoutes(verifyDeps));
  app.route("/", createVerifyPageRoutes(verifyDeps));

  // SLICE-234-47: refund+seam stack hoisted out of the jobs gate — the
  // verdicts seam depends only on the payment router, not ARC_SETTLE_KEY.
  const refundStack = deps.circleRuntime
    ? createEaasRefundStack({ router: deps.circleRuntime.router, evalUsd: cfg.evalUsd, net, chain })
    : null;

  app.route(
    "/",
    createEaasRoutes({
      paymentForPrice: paymentFor,
      verdictUsd: cfg.verdictUsd,
      scanUsd: cfg.scanUsd,
      maxBytes: cfg.maxBytes,
      rateRpm: cfg.rateRpm,
      signer,
      store,
      quota,
      async_: asyncDeps,
      ...(refundStack ? { seamForPrice: refundStack.seamForPrice } : {}),
      ...(anchorer && anchorStore
        ? {
          anchor: {
            anchorer,
            store: anchorStore,
            find: findAnchor,
            explorerTx: net.explorerTx,
          },
        }
        : {}),
      ...(chainService ? { chain: chainService } : {}),
    }),
  );

  // ─── SLICE-154-3: external job evaluation ──────────────────────
  // Settle authority gates the paid surface: env needs ARC_SETTLE_KEY;
  // socket backend = SocketSigner, liveness via health-gate (173-2).
  if (!settle.wallet || (settle.account === null && !settle.socketSigner)) {
    logger.warn("EaaS jobs API NOT mounted — ARC_SETTLE_KEY missing (DEPLOYER fallback removed in EPIC-173)");
  } else {
    const contracts = createContractRegistry({
      store: pickContractStore(db),
      read: read as never,
      chainId,
    });
    const evalStore = pickEvalStore(db);

    app.route(
      "/",
      createEaasJobsRoutes({
        contracts,
        evalStore,
        evalUsd: cfg.evalUsd,
        rateRpm: cfg.rateRpm,
        chainId,
        paymentForPrice: paymentFor,
        seamTwoPhase: refundStack!.seam,
        quota,
        async_: asyncDeps,
        escrowFor: (rec) =>
          createErc8183({
            read: read as never,
            contract: rec.address,
            usdc: net.chain.usdc,
            ...(rec.variant ? { variant: rec.variant } : {}),
          }),
        wallet: settle.wallet as never,
        settlerAddress: settle.settlerAddress,
        // SLICE-173-4: socket backend — liveness ping + operator alert on down.
        ...(settle.signerPing ? { signerPing: settle.signerPing, signerDownNotify: createSignerDownNotifier() } : {}),
        estimateGas: async (args) =>
          read.estimateContractGas({
            ...args,
            abi: args.abi as never,
          } as never),
        gasCap: cfg.gasCap,
        policy: POLICY_REGISTRY,
        signer,
        verdictStore: store,
        ...(anchorer ? { anchorer } : {}),
        ...(chainService ? { chain: chainService } : {}),
        reputation: {
          registry: net.reputationRegistry,
          memo: net.memo,
        },
        // EPIC-173: feedback is an ops-authority tx; no ops key → eval.ts skips it.
        ...(ops.wallet && ops.account ? {
          sendTx: async (tx: { to: `0x${string}`; data: `0x${string}` }) =>
            ops.wallet!.sendTransaction({
              account: ops.account!, to: tx.to, data: tx.data, chain,
            }),
        } : {}),
        // agentId resolution is venue-store + ARC_EAAS_AGENTID_MAP env
        // ("0xwallet:agentId,…"); unresolved → feedback skipped.
        resolveAgentId: async (provider) => {
          const map = process.env.ARC_EAAS_AGENTID_MAP ?? "";
          for (const part of map.split(",")) {
            const [w, id] = part.split(":").map((s) => s.trim());
            if (w?.toLowerCase() === provider.toLowerCase() && id) {
              const n = BigInt(id);
              return Number.isSafeInteger(Number(n)) ? n : null;
            }
          }
          return null;
        },
      }),
    );
    logger.info("EaaS jobs API mounted", {
      evalUsd: cfg.evalUsd,
      gasCap: cfg.gasCap,
      settler: typeof settle.settlerAddress === "function" ? "socket-signer" : settle.settlerAddress,
      ops: ops.account?.address ?? null,
      network: net.name,
    });
  }

  // Subscribe + status routes — tier prices keyed to the quota map;
  // custom tiers priced at the pro rate until they get their own env var.
  const tierPrices: Record<string, string> = {};
  for (const tier of Object.keys(cfg.tierQuotas)) {
    tierPrices[tier] = tier === "basic" ? cfg.tierBasicUsd : cfg.tierProUsd;
  }
  app.route(
    "/",
    createEaasBillingRoutes({
      tierPrices,
      tiers: cfg.tierQuotas,
      paymentForPrice: paymentFor,
      minter: resolveAccessPassMinter(),
      store: subStore,
      rateRpm: cfg.rateRpm,
    }),
  );

  logger.info("EaaS verdict API mounted", {
    verdictUsd: cfg.verdictUsd, scanUsd: cfg.scanUsd, store: store.name,
    chainId, memoAnchor: cfg.memoAnchor && !!anchorer, tiers: Object.keys(cfg.tierQuotas),
  });
}
