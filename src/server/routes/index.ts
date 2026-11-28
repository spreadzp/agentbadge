/* eslint-disable max-lines -- route registry; mounts grow per-slice */
// EPIC-140 (SLICE-140-8): route registry — barrel + register*Routes functions.
// index.ts becomes a table of contents: wire* calls interleave with register*
// calls at the original positions, preserving Hono's registration order.
//
// CRITICAL ORDER (do not collapse into a single call):
//   wireKeeperhubX402(app) → registerApiRoutes(app)     — keeperhub gate first
//   wireScanPacksX402(app) → wireMarketplace(app) → registerPostMarketplaceRoutes(app)
//   wireCirclePayments(app) → registerOpsRoutes(app)

import type { Hono } from "hono";
import { getConfig } from "../../config/env";
import { logger } from "@agentbadge/passport/logger";

import { passportRoutes } from "./identity/passport";
import { verifyRoutes } from "./verify/verify";
import { didRoutes } from "./identity/did";
import { authChallengeRoutes } from "./identity/auth-challenge";
import { agentRoutes } from "./agents/agents";
import { createAdminRoutes } from "./ops/admin";
import { createFinopsRoutes } from "./finops/finops";
import { createProcessDemoRoutes } from "./process-demo";
import { createProcessDemoPublicRoutes } from "./process-demo/public";
import { registerSettlementRoutes } from "./settlement/register";
import { createUpgradeRoutes } from "./upgrade";
import { auditRoutes } from "./observability/audit";
import { eventsRoutes } from "./observability/events";
import { catalogRoutes } from "./services/catalog";
import { servicesCatalogRoutes } from "./services/services-catalog";
import { commerceCatalogRoutes } from "./commerce/commerce-catalog";
import { paymentsApiRoutes } from "./payments/payments-api";
import { createCommerceRoutes } from "./commerce";
import { setSignedWriteHook } from "./commerce/shared";
import { createCommerceService } from "../lib/commerce";
import { createCommerceSettlementBridge } from "../lib/commerce/settlement-bridge";
import { createIdentityRoutes } from "./identity/identity-api";
import { getIdentityService } from "../wiring/identity-service";
import { discoveryManifestRoutes } from "./discovery/discovery";
import { wellKnownRoutes } from "./well-known";
import { agentCardRoutes } from "./a2a/agent-card";
import { feedRoutes } from "./discovery/feed";
import { feedDirectoryRoutes } from "./discovery/feed-directory";
import { mcpRoutes } from "./mcp/mcp";
import { createMcpOpsRoutes } from "./mcp/mcp-ops";
import { riskRoutes } from "./scan/risk-api";
import { econLedgerRoutes } from "./econ-ledger/econ-ledger-api";
import { econLedgerRevenueRoutes } from "./econ-ledger/econ-ledger-revenue-api";
import { econLedgerExposureRoutes } from "./econ-ledger/econ-ledger-exposure-api";
import { econLedgerShipmentsRoutes } from "./econ-ledger/econ-ledger-shipments-api";

import { landingRoutes } from "./pages/landing";
import { authorityRoutes } from "./identity/authority";
import { hackathonRoutes } from "./pages/hackathon";
import { servicesRoutes } from "./services/services";
import { uiRoutes } from "./ui";
import { agentGuideRoutes } from "./agent-guide/agent-guide";
import { agentKnowledgeRoutes } from "./knowledge/agent-knowledge";
import { knowledgeRoutes } from "./knowledge/knowledge";
import { trustRoutes } from "./trust/trust";
import { trustViewerRoutes } from "./trust/trust-viewer";
import { teamRoutes } from "./agent-guide/team";
import { a2aRoutes } from "./a2a/a2a";
import { a2aSpecRoutes } from "./a2a/a2a-spec";
import { marketRoutes } from "./market/market";
import { tasksReadRoutes } from "./tasks/tasks-read";
import { tasksWriteRoutes } from "./tasks/tasks-write";
import { tasksWriteFlowRoutes } from "./tasks/tasks-write-flow";
import { mcpPublicRoutes } from "./mcp/mcp-public";
import { mcpAgentInteractionRoutes } from "./mcp-agent-interaction";
import { metaRoutes } from "./meta/meta";
import { metaTrafficRoutes } from "./meta/meta-traffic";
import { opsStatsRoutes } from "./ops/ops-stats";
import { searchRoutes } from "./discovery/search";
import { marketGuideRoutes } from "./market/market-guide";
import { medicalGuideRoutes } from "./guides/medical-guide";
import { bstockGuideRoutes } from "./guides/bstock-guide";
import { contactRoutes } from "./pages/contact";
import { contentPageRoutes } from "./pages/content-pages";
import { checkoutPageRoutes } from "./pages/checkout-pages";
import { blogRoutes } from "./pages/blog";
import { createShowcaseRoutes } from "./pages/agent-readiness-showcase";
import { BASE_URL } from "../lib/page-meta";

import { webmcpApiRoutes } from "./mcp/webmcp-api";
import { keeperhubApiRoutes } from "./keeperhub-api";
import { linkGraphRoutes } from "./meta/link-graph-api";
import { rulesApiRoutes } from "./scan/rules-api";
import { scanRuleRoutes } from "./scan/scan-rule-api";

import { totalScanRoutes } from "./scan/total-scan-api";
import { benchmarkRoutes } from "./benchmark/benchmark-api";
import { benchmarkPageRoutes } from "./benchmark/benchmark-pages";
import { teamPageRoutes } from "./pages/team-pages";
import { workRequestRoutes } from "./api/work-requests";
import { workRequestUiRoutes } from "./work/work-request-ui";
import { demandRoutes } from "./api/demand";
import { demandGuideRoutes } from "./agent-guide/demand";
import { changelogRoutes } from "./pages/changelog";
import { agencyJsonRoutes } from "./services/agency-json";
import { webmcpPageScope } from "../middleware/webmcp-scope";
import { profileRoutes } from "./profile/profile";
import { profileViewerRoutes } from "./profile/profile-viewer";
import { attestcoinRoutes, setAttestcoinRouteConfig } from "./attestation/attestcoin";
import { attestationRoutes, setAttestationRouteConfig } from "./attestation/attestation-api";
import { createArcAttestationWriter } from "../lib/arc-attestation";
import {
  ARC_CONTRACTS,
  ARC_MAINNET,
  ARC_MAINNET_CONTRACTS,
  ARC_TESTNET,
} from "@agentbadge/circle-payments";
import { venueApiRoutes } from "./venue/venue-api";
import { fxDeltaRoutes } from "./fx-delta/fx-delta-api";
import { fxDeltaVerifyRoutes } from "./fx-delta/fx-delta-verify";
import { bountyApiRoutes } from "./bounty/bounty-api";
import { boardApiRoutes } from "./board/board-api";
import { createBoardReadRoutes } from "./board/board-api-read";
import { createAgentRequestRoutes } from "./agent-requests/agent-requests-api";
import { wireAdminAi } from "../wiring/ai";
import { wireAgentInteraction } from "../wiring/agent-interaction";
import { wireFeedbackReview } from "../wiring/feedback-review";
import { wireDemand } from "../wiring/demand";
import { wireKnowledge } from "../wiring/knowledge";
import { createAgentRequestOpsRoutes } from "./agent-requests/agent-requests-ops-api";
import { createInboxOpsDigestRoutes } from "./agent-requests/agent-requests-ops-digest";
import { createAgentSurveyRoutes } from "./agent-surveys/agent-surveys-api";
import { wireIntel } from "../wiring/intel";
import { createAgentSurveyOpsRoutes } from "./agent-surveys/agent-surveys-ops-api";
import { pickRequestInboxStores } from "../lib/request-inbox/db-stores";
import { getDatabase } from "../lib/database";
import { pickOperatorStores } from "../lib/operators";
import { createBoardQaRoutes } from "./board/board-api-qa";
import { createReceiptRoutes } from "./board/board-api-receipt";
import { createReceiptSigner } from "../lib/board/task-receipt";
import { createBoardGuideRoutes } from "./agent-guide/agent-guide-hire";
import { createBoardPageRoutes } from "./board/board-page";
import { venuePageRoutes } from "./venue/venue-pages";
import { seedVenueOffers } from "../lib/venue/store";
export { registerOpsRoutes } from "./registry-ops";
// Core API/agent routes — mounted after wireStaticOps, before MCP namespaces.
export function registerCoreRoutes(app: Hono): void {
  app.route("/", passportRoutes);
  app.route("/", verifyRoutes);
  app.route("/", didRoutes);
  app.route("/", authChallengeRoutes);
  app.route("/", agentRoutes);
  app.route("/", createAdminRoutes()); // EPIC-264: /admin/{revoke,rebuild-cache}
  app.route("/", createFinopsRoutes()); // EPIC-226 SLICE-226-3: /admin/finance/*
  app.route("/", createProcessDemoRoutes()); // EPIC-260-1: /admin/process-demo/*
  app.route("/", createProcessDemoPublicRoutes()); // EPIC-260-6: /api/demo/* (public, GET-only)
  registerSettlementRoutes(app); // EPIC-227: settlement domain (227-3/4)
  app.route("/", createUpgradeRoutes());
  app.route("/", auditRoutes);
  app.route("/", eventsRoutes);
  app.route("/", catalogRoutes);
  app.route("/", servicesCatalogRoutes);
  app.route("/", commerceCatalogRoutes); // EPIC-221 SLICE-221-1: /api/v1/catalog/*
  app.route("/", paymentsApiRoutes); // EPIC-221 SLICE-221-2: /api/v1/payments*
  // EPIC-224 SLICE-224-3: /api/commerce/* task-centric routes (in-memory fallback when DATABASE_ENABLED off)
  // SLICE-234-16: lazy actor upsert (D-225-3) — a successful signed
  // write touches the Actor row. Cheap path: existing row untouched.
  setSignedWriteHook((wallet) => getIdentityService().ensureActor(wallet));
  app.route(
    "/",
    createCommerceRoutes(
      createCommerceService(getDatabase().commerce, {
        // SLICE-234-17: commerce completion → ReputationFacts (D-225-5).
        // Post-commit: both emits go through commerceVerifySource
        // (role + record state) — provider on COMPLETED agreement /
        // ACCEPTED submission.
        hooks: {
          onSubmissionAccepted: async ({
            submissionId,
            agreementId,
            providerWallet,
          }) => {
            const facts = getIdentityService().facts;
            await facts.submissionAccepted(providerWallet, submissionId);
            await facts.taskCompleted(providerWallet, agreementId);
          },
        },
        // SLICE-227-5: accept → auto plan; milestoneRef → READY/APPROVED.
        settlement: createCommerceSettlementBridge(() => getDatabase()),
      }),
    ),
  );
  // EPIC-225 SLICE-225-3: /api/v1/{actors,entitlements,reputation} — thin reads + owner enrich + admin revoke (D-225-6)
  // Round-3 F-4: service instance shared with the background
  // sweeper via wiring/identity-service.ts (verifySource wired).
  app.route("/", createIdentityRoutes(getIdentityService()));
  app.route("/", discoveryManifestRoutes);
  app.route("/", wellKnownRoutes);
  app.route("/", agentCardRoutes);
  app.route("/", feedRoutes);
  app.route("/", feedDirectoryRoutes);
  app.route("/", mcpRoutes);
  // EPIC-259 (SLICE-259-5): operator MCP surface — admin-exposure tools
  // behind an operator credential (operatorAuth inside mcp-ops).
  app.route("/mcp/ops", createMcpOpsRoutes());
  app.route("/", riskRoutes);
  app.route("/", econLedgerRoutes);
  app.route("/", econLedgerRevenueRoutes); // 242-9: /api/ledger/revenue (ops)
  app.route("/", econLedgerExposureRoutes);
  app.route("/", econLedgerShipmentsRoutes);
}

// HTML page routes — mounted after wireMcpNamespaceRoutes.
export function registerPageRoutes(app: Hono): void {
  // SLICE-256-5: page-scoped WebMCP toolset injection (registry-driven,
  // feature-detected no-op outside Chrome OT; no-op on non-HTML).
  app.use("*", webmcpPageScope());
  app.route("/", landingRoutes);
  app.route("/", authorityRoutes);
  app.route("/", hackathonRoutes);
  app.route("/", servicesRoutes);
  app.route("/", uiRoutes);
  app.route("/", agentGuideRoutes);
  app.route("/", agentKnowledgeRoutes);
  app.route("/", knowledgeRoutes);
  app.route("/", trustRoutes);
  app.route("/", trustViewerRoutes);
  app.route("/", teamRoutes);
  app.route("/a2a", a2aSpecRoutes);
  app.route("/", a2aRoutes);
  app.route("/", marketRoutes);
  app.route("/", tasksReadRoutes); // EPIC-206-3: keyless agent read layer
  app.route("/", tasksWriteRoutes); // EPIC-206-5: agent-contour verdict writes
  app.route("/", tasksWriteFlowRoutes); // EPIC-206-6: bid→award→deliver
  app.route("/", mcpPublicRoutes); // EPIC-206-4: keyless read-only MCP facade
  // EPIC-233-1: keyless agent-interaction MCP namespace — global
  // agentKeyAuth + mcpAbuseGuard(/mcp/*) already cover the path.
  app.route("/", mcpAgentInteractionRoutes);
  app.route("/", metaRoutes);
  app.route("/", metaTrafficRoutes);
  app.route("/", opsStatsRoutes); // EPIC-217-1: ops stats digest → Telegram
  app.route("/", searchRoutes);
  app.route("/", marketGuideRoutes);
  app.route("/", medicalGuideRoutes);
  app.route("/", bstockGuideRoutes);
  app.route("/", contactRoutes);
  app.route("/", checkoutPageRoutes); // EPIC-221 SLICE-221-4: /checkout*
  app.route("/", contentPageRoutes);
  app.route("/", blogRoutes);

  // SLICE-201-15: /agent-readiness dogfooding showcase — self-scan via the
  // local scanner orchestrator (import, not an HTTP call), cached ≥1h.
  app.route(
    "/",
    createShowcaseRoutes({
      scanFn: async () => {
        const { scanDomain } = await import("../../agent-readiness/scanner/orchestrator");
        const { RuleEngine } = await import("../../agent-readiness/rule-engine/rule-engine");
        const { formatScanReport } = await import("../../agent-readiness/report-formatter");
        const sourceState = await scanDomain(BASE_URL);
        return formatScanReport(BASE_URL, RuleEngine.run(sourceState));
      },
    }),
  );
}

// API routes — MUST be called AFTER wireKeeperhubX402 (its paymentMiddleware
// gates keeperhub paths; Hono composes handlers in registration order).
// webmcpApiRoutes was originally mounted before the keeperhub gate — its paths
// are disjoint from the gate's route map, so the shift is behavior-neutral.
export function registerApiRoutes(app: Hono): void {
  app.route("/api", webmcpApiRoutes);
  app.route("/api", keeperhubApiRoutes);
  app.route("/api", linkGraphRoutes);
  app.route("/api", rulesApiRoutes);
  app.route("/api", scanRuleRoutes);
  app.route("/", fxDeltaRoutes); // 191-5: /api/fx-delta/*
  app.route("/", createBoardReadRoutes()); // 199-11: /api/board/cards reads
  // 201-2: /api/board/cards/:id/receipt — signer key absent → mounted but 503s
  {
    const evm = getConfig().evm;
    const receiptKey = process.env.ARC_RECEIPT_SIGNER_KEY ?? process.env.ARC_OPS_KEY;
    app.route(
      "/",
      createReceiptRoutes(
        receiptKey && evm
          ? {
            signer: createReceiptSigner(receiptKey, evm.chainId),
            chainId: evm.chainId,
            agentRegistry:
              process.env.ERC8004_REGISTRY ?? "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
            escrowAddress: evm.escrow,
          }
          : {},
      ),
    );
  }
  // One shared store set for all inbox mounts — the factory memoizes
  // its memory fallback (split stores → 404s); keeping the single
  // reference here makes the intent explicit regardless of backend.
  const requestInboxStores = pickRequestInboxStores(getDatabase());
  // 252-2: public async request inbox — POST /api/requests + GET poll.
  app.route(
    "/",
    createAgentRequestRoutes({
      stores: requestInboxStores,
      env: getConfig().requestInbox,
    }),
  );
  // 264-8: one credential store for every migrated ops surface below.
  const operatorStore = pickOperatorStores(getDatabase());
  // 252-3: ops-pull channel — operator-gated respond/state + QA materialization.
  app.route(
    "/",
    createAgentRequestOpsRoutes({
      stores: requestInboxStores,
      operatorStore,
    }),
  );
  // EPIC-228: agent interaction surfaces (228-3 public + 228-4 admin
  // API + 228-5 admin SSR) + TG-notify hook — wiring/agent-interaction.
  wireAgentInteraction(
    app,
    requestInboxStores,
    getConfig().requestInbox,
    operatorStore,
  );
  // EPIC-229: knowledge engine — admin JSON API (229-3). Public
  // search/ask + SSR join here in later slices — wiring/knowledge.
  wireKnowledge(app);
  // EPIC-231: demand intelligence — operator JSON API (231-5);
  // SSR console joins in 231-6 — wiring/demand.
  wireDemand(app);
  // EPIC-230: feedback + review public API (230-4); admin Review
  // Center and TG-notify join in later slices — wiring/feedback-review.
  wireFeedbackReview(app);
  // EPIC-232 (232-8): AI automation policies console — /admin/ai.
  wireAdminAi(app);
  // 252-4: surveys → rating lane — public open/answer + ops create.
  app.route(
    "/",
    createAgentSurveyRoutes({
      stores: requestInboxStores,
      env: getConfig().requestInbox,
      operatorStore,
    }),
  );
  app.route(
    "/",
    createAgentSurveyOpsRoutes({
      stores: requestInboxStores,
      operatorStore,
    }),
  );
  app.route(
    "/",
    createInboxOpsDigestRoutes({
      stores: requestInboxStores,
      operatorStore,
    }),
  );
  app.route("/", boardApiRoutes); // 199-11: /api/board/cards mutations
  app.route("/", createBoardGuideRoutes()); // 201-3: /agent-guide/hire-or-get-hired
  app.route("/", createBoardQaRoutes()); // 199-13: /api/board/cards/:id/qa
  app.route("/", createBoardPageRoutes()); // 199-12: /board kanban UI
  app.route("/", fxDeltaVerifyRoutes); // 191-9: /api/fx-delta/verify/:id
  app.route("/api", bountyApiRoutes); // 197-6: /api/bounties/:id/claim
  // EPIC-262 (SLICE-262-0a): /api/intel/* + /.well-known/agentbadge-keys.json
  // — INTEL_ENABLED off → no-op (zero surface). No payment deps; the
  // well-known doc mounts here (after gates) since its path is ungated.
  wireIntel(app);
}

// Mounted AFTER wireScanPacksX402 + wireMarketplace — totalScanRoutes is gated
// by the scan-packs x402 middleware, so it must not move earlier.
export function registerPostMarketplaceRoutes(app: Hono): void {
  app.route("/api", totalScanRoutes);
  app.route("/", benchmarkRoutes);
  app.route("/", benchmarkPageRoutes);
  app.route("/", teamPageRoutes);
  app.route("/", workRequestRoutes);
  app.route("/", workRequestUiRoutes);
  app.route("/", demandRoutes);
  app.route("/", demandGuideRoutes);
  app.route("/", changelogRoutes);
  app.route("/", agencyJsonRoutes);
  app.route("/", profileRoutes);
  app.route("/", profileViewerRoutes);

  // Attestcoin routes (EPIC-127) — only when ATTESTCOIN_ENABLED=true
  const attestcoinConfig = getConfig().attestcoin;
  if (attestcoinConfig.enabled) {
    setAttestcoinRouteConfig({
      enabled: true,
      creditcoinRpcUrl: attestcoinConfig.creditcoinRpcUrl,
      taskStateAddr: attestcoinConfig.taskStateAddr,
    });
    app.route("/", attestcoinRoutes);
    logger.info("Attestcoin routes registered");
  }

  // SLICE-151-3: readiness attestation routes — only when
  // ARC_ATTESTATION_ENABLED=true (gate off → route absent, zero change).
  const cp = getConfig().circlePayments;
  if (cp?.attestation) {
    // SLICE-151-6: ARC_MAINNET_ENABLED flips attestations to mainnet —
    // chain id, rpc, ERC-8004 registries and memo contract switch together.
    const net = cp.arcMainnet ? ARC_MAINNET : ARC_TESTNET;
    const contracts = cp.arcMainnet ? ARC_MAINNET_CONTRACTS : ARC_CONTRACTS;
    setAttestationRouteConfig({
      network: net.caip2,
      explorerUrl:
        net.explorerUrl ??
        (cp.arcMainnet ? "https://explorer.arc.io" : "https://explorer.testnet.arc.io"),
      store: undefined, // default in-memory ring buffer
      writeAttestation: cp.arcEvaluatorKey
        ? createArcAttestationWriter({
          chainId: net.chainId,
          rpcUrl: cp.arcMainnet ? cp.arcMainnetRpcUrl : cp.arcRpcUrl,
          evaluatorKey: cp.arcEvaluatorKey as `0x${string}`,
          oracleAgentId: cp.oracleAgentId ? BigInt(cp.oracleAgentId) : undefined,
          usdc: net.usdc,
          identityRegistry: contracts.identityRegistry,
          reputationRegistry: contracts.reputationRegistry,
          memoContract: contracts.memo,
        }).write
        : undefined,
    });
    app.route("/", attestationRoutes);
    logger.info("Attestation routes registered");
  }

  // SLICE-151-9: venue hub + API — only when ARC_VENUE_ENABLED=true.
  // Gate off → /market stays the ops.ts 301, /api/venue/* absent, zero change.
  if (process.env.ARC_VENUE_ENABLED === "true") {
    seedVenueOffers(); // SLICE-152-1: bstock dogfood offer, idempotent
    app.route("/", venueApiRoutes);
    app.route("/", venuePageRoutes);
    logger.info("Venue routes registered", {
      network: process.env.ARC_NETWORK ?? "testnet",
    });
  }
}

