// EPIC-140 (SLICE-140-5): Circle nanopayments wiring extracted from index.ts.
// circleIdentityLookup + createCirclePaymentsRuntime + identity/demo routes +
// circle MCP tools (default "all" + market namespaces).
// marketNs is passed in from wiring/mcp-namespaces.ts (SLICE-140-6) — the
// namespace handle is created there, not duplicated here.

import type { Hono } from "hono";
import type { NamespaceRegistry } from "@agentbadge/mcp";
import { getNftsForAccount } from "@agentbadge/hedera-core";
import { logger } from "@agentbadge/passport/logger";
import { getConfig } from "../../config/env";
import {
  createCirclePaymentsRuntime,
  type CirclePaymentsRuntime,
} from "../lib/circle-payments";
import { createIdentityRoutes } from "../routes/identity/identity";
import { createDemoRoutes } from "../routes/demo/demo";
import { createGatewayDepositRoutes } from "../routes/payments/pay-gateway";
import { createPaymentsHealthRoutes } from "../routes/payments/payments-health";
import { createFacilitatorProbe } from "../lib/circle-payments-probe";
import { probeSluzen } from "../lib/sluzen/probe";
import { createPaymentAlertSink } from "../lib/payment-alerts";
import {
  createCrosschainPaymentsStore,
  createSettlePoller,
  crosschainStats,
  recordPayment,
  settleTerminalOutcome,
} from "../lib/crosschain-payments";
import { auditStore } from "../lib/keeperhub-audit-store";
import { gatewayExpiryRate } from "../metrics/metrics";
import { captureError } from "../lib/sentry";
// EPIC-150: circle MCP tools live in @agentbadge/mcp (named exports,
// not in registerAllTools — registered here into all + market ns).
import {
  registerCirclePayTools,
  setCirclePayToolConfig,
  registerPaymentStatusTools,
  setPaymentStatusToolConfig,
  registerAgentIdentityTools,
  setAgentIdentityToolConfig,
  registerCircleWalletBalanceTools,
  setCircleWalletBalanceToolConfig,
  registerSupportedNetworksTools,
  setSupportedNetworksToolConfig,
  registerPaymentHistoryTools,
  setPaymentHistoryToolConfig,
} from "@agentbadge/mcp";

export function wireCirclePayments(app: Hono, ns: { marketNs: NamespaceRegistry }): CirclePaymentsRuntime | undefined {
  const { marketNs } = ns;
  // Circle nanopayments (EPIC-129) — only when CIRCLE_PAYMENTS_ENABLED=true.
  // Master flag off → zero behavior change (old x402 paths stay as-is).
  const circleCfg = getConfig().circlePayments;

  /**
   * Passport lookup for the 402 identity extension + /api/identity route.
   * EVM address → Hedera account via mirror node → passport NFT check.
   * Server EOA (seller) has no Hedera account — falls back to the
   * operator account, which holds the server's own passport.
   */
  const MIRROR_BASE =
    getConfig().hederaNetwork === "mainnet"
      ? "https://mainnet.mirrornode.hedera.com/api/v1"
      : "https://testnet.mirrornode.hedera.com/api/v1";

  const circleIdentityLookup = async (
    address: string,
  ): Promise<
    | {
      passportTokenId: string;
      readinessScore?: number;
      mintTx?: string;
      issuedAt?: string;
      chain?: string;
    }
    | undefined
  > => {
    const cfg = getConfig();
    let accountId: string | undefined;
    try {
      const res = await fetch(`${MIRROR_BASE}/accounts/${address}`);
      if (res.ok) {
        const data = (await res.json()) as { account?: string };
        accountId = data.account;
      }
    } catch {
      /* fall through to seller fallback */
    }
    if (
      !accountId &&
      circleCfg &&
      address.toLowerCase() === circleCfg.sellerAddress.toLowerCase()
    ) {
      accountId = cfg.hederaOperatorId;
    }
    if (!accountId) return undefined;

    const nfts = await getNftsForAccount(accountId);
    const nft = nfts.find(
      (n) => n.token_id === cfg.passportTokenId && !n.deleted,
    );
    if (!nft) return undefined;
    return {
      passportTokenId: `${nft.token_id}:${nft.serial_number}`,
      issuedAt: new Date(
        Number(nft.created_timestamp.split(".")[0]) * 1000,
      ).toISOString(),
      chain: "hedera",
    };
  };

  if (circleCfg?.enabled) {
    try {
      // SLICE-156-3: settle-attribution store + poller — created per
      // runtime so tests get isolated instances; gateway-gated poller.
      const crosschainStore = createCrosschainPaymentsStore();
      const crosschainPoller = createSettlePoller({
        store: crosschainStore,
        statusLookup: (ref) => circleRuntimeRef.statusLookup(ref),
        pollMs: circleCfg.gatewaySettlePollMs ?? 30_000,
        onTerminal: (e) => {
          // SLICE-156-5: mark churned on unpaid terminal states, emit
          // payment.expired/payment.failed to audit, refresh expiry_rate.
          const event = settleTerminalOutcome(crosschainStore, e);
          if (event === "payment.expired" || event === "payment.failed") {
            void auditStore.add({
              source: "crosschain-payments",
              siteUrl: e.ref.id,
              status: "failed",
              error: event,
              executionId: e.id,
              ...(e.settleTx ? { txHashes: [e.settleTx] } : {}),
            });
          }
          gatewayExpiryRate.set(crosschainStats(crosschainStore).expiryRate);
          logger.info("crosschain payment terminal", {
            id: e.id, state: e.state, scheme: e.scheme,
            sourceChain: e.sourceChain, settleTx: e.settleTx,
            churned: e.churned ?? false,
          });
        },
      });
      // statusLookup lives on the runtime — resolved lazily per tick.
      let circleRuntimeRef: CirclePaymentsRuntime;
      // SLICE-160-3: env-gated webhook alert sink for fulfillment
      // failures (composes with structured log + Sentry below).
      const paymentAlertSink = createPaymentAlertSink({
        webhookUrl: process.env.PAYMENT_ALERT_WEBHOOK_URL,
      });
      const circleRuntime = createCirclePaymentsRuntime(circleCfg, {
        identityLookup: circleIdentityLookup,
        recordSettle: (payment, path, payTo) => {
          try {
            recordPayment(
              crosschainStore,
              payment,
              path,
              payTo,
              circleCfg.gatewayExpiryGraceMs ?? 600_000,
            );
          } catch (e) {
            logger.warn("crosschain payment record failed", {
              error: e instanceof Error ? e.message : String(e),
            });
          }
        },
        onFailure: (f) => {
          logger.error("Payment fulfillment failure after confirmed settle", {
            scheme: f.scheme,
            network: f.network,
            payer: f.payer,
            amount: f.amount,
            reason: f.reason,
            txRef: f.txRef,
          });
          captureError(new Error(`payment-fulfillment: ${f.reason}`), {
            tags: { scheme: f.scheme, network: f.network },
          });
          // SLICE-160-3: optional webhook sink (PAYMENT_ALERT_WEBHOOK_URL),
          // rate-limited per reason_class — alerting is best-effort.
          paymentAlertSink(f);
        },
      });
      circleRuntimeRef = circleRuntime;
      // SLICE-160-2: ops health rollup — rails/facilitator/gateway/
      // failures in one gated endpoint (bearer = METRICS_BEARER_TOKEN).
      // Facilitator probe is the cached in-band impl from *-probe.ts.
      app.route(
        "/",
        createPaymentsHealthRoutes({
          gatewayEnabled: circleCfg.gateway === true,
          arcEnabled: circleCfg.arc === true,
          gatewayProbeUp: () => circleRuntime.gatewayProbe?.isUp() ?? true,
          crosschainStore,
          failureStore: circleRuntime.failureStore,
          facilitatorProbe: createFacilitatorProbe({
            url: circleCfg.gatewayApiUrl,
          }),
          facilitatorTarget: new URL(circleCfg.gatewayApiUrl).host,
          // EPIC-210: Sluzen pilot rail health (present only when enabled).
          ...(getConfig().sluzen?.enabled
            ? {
              sluzenProbe: () =>
                probeSluzen(getConfig().sluzen!),
            }
            : {}),
        }),
      );
      // Poller only matters when the gateway rail can leave a payment in
      // `settling` — exact/arc settle synchronously (straight to settled).
      if (circleCfg.gateway) crosschainPoller.start();
      if (circleCfg.identity) {
        app.route(
          "/",
          createIdentityRoutes({
            payment: circleRuntime.paymentFor("identity.verify"),
            lookup: circleRuntime.lookup,
          }),
        );
      }
      // SLICE-129-23: demo pair — verified (extension) vs raw (no extension)
      app.route(
        "/",
        createDemoRoutes({
          verifiedPayment: circleRuntime.paymentFor("demo.data"),
          rawPayment: circleRuntime.paymentFor("demo.data", {
            identity: false,
          }),
        }),
      );
      // SLICE-156-2: buyer Gateway onboarding — deposit-info + deposit QR.
      // Mounted only when the gateway rail is offered.
      if (circleCfg.gateway) {
        // SLICE-156-5: deps enable buyer transfer-status lookup.
        app.route(
          "/",
          createGatewayDepositRoutes(circleCfg, {
            store: crosschainStore,
            statusLookup: (ref) => circleRuntimeRef.statusLookup(ref),
          }),
        );
      }
      // SLICE-129-15/16: circle MCP tools — "all" + market namespaces
      setCirclePayToolConfig({ router: circleRuntime.router });
      registerCirclePayTools();
      registerCirclePayTools(marketNs);
      setPaymentStatusToolConfig({ statusLookup: circleRuntime.statusLookup });
      registerPaymentStatusTools();
      registerPaymentStatusTools(marketNs);
      setAgentIdentityToolConfig({ lookup: circleRuntime.lookup });
      registerAgentIdentityTools();
      registerAgentIdentityTools(marketNs);
      setCircleWalletBalanceToolConfig({
        balanceLookup: circleRuntime.balanceLookup,
      });
      registerCircleWalletBalanceTools();
      registerCircleWalletBalanceTools(marketNs);
      setSupportedNetworksToolConfig({
        router: circleRuntime.router,
        getFlags: () => {
          const c = getConfig().circlePayments;
          return {
            gateway: c?.gateway ?? false,
            arc: (c?.arc ?? false) || Boolean(circleRuntime.arcSelfSettle),
            identity: c?.identity ?? false,
            escrow: c?.escrow ?? false,
          };
        },
      });
      registerSupportedNetworksTools();
      registerSupportedNetworksTools(marketNs);
      setPaymentHistoryToolConfig({
        paymentHistory: circleRuntime.paymentHistory,
      });
      registerPaymentHistoryTools();
      registerPaymentHistoryTools(marketNs);
      logger.info("Circle payments wired", {
        gateway: circleCfg.gateway,
        arc: circleCfg.arc,
        identity: circleCfg.identity,
      });
      // SLICE-154-2: expose the runtime so downstream wiring (eaas x402)
      // can reuse paymentForPrice without re-constructing rails.
      return circleRuntime;
    } catch (e) {
      logger.error("Failed to wire circle payments — feature disabled", {
        error: e instanceof Error ? e.message : String(e),
      });
      captureError(e instanceof Error ? e : new Error(String(e)), {
        tags: { feature: "circle-payments" },
      });
    }
  }
  return undefined;
}
