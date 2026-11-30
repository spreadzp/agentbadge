/**
 * Circle nanopayments config section (EPIC-129 D19, EPIC-140 SLICE-140-25).
 * Optional — only loaded when CIRCLE_PAYMENTS_ENABLED=true.
 */

import type { CirclePaymentsConfig } from "./types";
import { booleanFlag, requiredAddress, requiredString } from "./validators";
import { getChain, type SupportedChain } from "@agentbadge/circle-payments";

/**
 * SLICE-156-1: `CIRCLE_GATEWAY_CHAINS` — CSV of CAIP-2 ids ("eip155:84532")
 * or numeric chain ids. Unknown values fail boot so a typo never yields a
 * silently-vanilla 402 surface.
 */
function loadGatewayChains(errors: string[]): SupportedChain[] | undefined {
  const raw = process.env.CIRCLE_GATEWAY_CHAINS?.trim();
  if (!raw) return undefined;
  const chains: SupportedChain[] = [];
  for (const item of raw.split(",")) {
    const id = item.trim();
    if (!id) continue;
    const chain = getChain(id.startsWith("eip155:") ? id : Number(id));
    if (!chain) {
      errors.push(`CIRCLE_GATEWAY_CHAINS: unknown chain id "${id}"`);
      continue;
    }
    if (!chain.gatewayWallet || !chain.facilitatorUrl) {
      errors.push(
        `CIRCLE_GATEWAY_CHAINS: "${id}" (${chain.name}) is not Gateway-covered`,
      );
      continue;
    }
    if (chains.some((c) => c.caip2 === chain.caip2)) continue;
    chains.push(chain);
  }
  return chains.length > 0 ? chains : undefined;
}

export function loadCirclePayments(
  errors: string[],
): CirclePaymentsConfig | undefined {
  if (!booleanFlag("CIRCLE_PAYMENTS_ENABLED")) return undefined;

  const sellerAddress = requiredAddress("CIRCLE_SELLER_ADDRESS", errors);
  const arc = booleanFlag("CIRCLE_ARC_ENABLED");
  const arcMainnet = booleanFlag("ARC_MAINNET_ENABLED");
  const escrow = booleanFlag("CIRCLE_ESCROW_ENABLED");
  let arcPrivateKey: string | undefined;
  if (arc || escrow) {
    arcPrivateKey = requiredString("ARC_PRIVATE_KEY", errors);
  }
  const attestation = booleanFlag("ARC_ATTESTATION_ENABLED");
  // EPIC-173 (D-173-1): the attestation/eval-write key is the ops
  // authority. ARC_OPS_KEY wins; ARC_EVALUATOR_KEY stays accepted for
  // one release (deprecated) — readKey() also emits the warn via keys.ts.
  let arcEvaluatorKey: string | undefined;
  if (arcMainnet || attestation) {
    const keyRe = /^0x[0-9a-fA-F]{64}$/;
    const ops = process.env.ARC_OPS_KEY;
    const legacy = process.env.ARC_EVALUATOR_KEY;
    if (ops && keyRe.test(ops)) {
      arcEvaluatorKey = ops;
    } else if (legacy && keyRe.test(legacy)) {
      arcEvaluatorKey = legacy;
    } else {
      errors.push(
        "ARC_OPS_KEY required when ARC_MAINNET_ENABLED or " +
          "ARC_ATTESTATION_ENABLED (ARC_EVALUATOR_KEY is deprecated)",
      );
    }
  }
  const circlePayments: CirclePaymentsConfig = {
    enabled: true,
    gateway: booleanFlag("CIRCLE_GATEWAY_ENABLED"),
    // SLICE-242-5: default-on; "false" removes exact accepts from the 402
    // surface so testnet USDC can't buy the live service.
    exact: process.env.CIRCLE_EXACT_ENABLED !== "false",
    gatewayChains: loadGatewayChains(errors),
    gatewayProbeMs: process.env.CIRCLE_GATEWAY_PROBE_MS
      ? Number(process.env.CIRCLE_GATEWAY_PROBE_MS)
      : undefined,
    gatewayDownMs: process.env.CIRCLE_GATEWAY_DOWN_MS
      ? Number(process.env.CIRCLE_GATEWAY_DOWN_MS)
      : undefined,
    gatewayMinDepositUsd:
      process.env.GATEWAY_MIN_DEPOSIT_USD?.trim() || "0.10",
    gatewaySettlePollMs: process.env.GATEWAY_SETTLE_POLL_MS
      ? Number(process.env.GATEWAY_SETTLE_POLL_MS)
      : undefined,
    gatewayExpiryGraceMs: process.env.GATEWAY_EXPIRY_GRACE_MS
      ? Number(process.env.GATEWAY_EXPIRY_GRACE_MS)
      : undefined,
    gatewayCrosschainTakeUsd:
      process.env.GATEWAY_CROSSCHAIN_TAKE_USD?.trim() || "0",
    arc,
    identity: booleanFlag("CIRCLE_IDENTITY_ENABLED"),
    escrow,
    gatewayApiUrl:
      process.env.CIRCLE_GATEWAY_API_URL ??
      "https://gateway-api-testnet.circle.com",
    arcRpcUrl: process.env.ARC_RPC_URL ?? "https://rpc.testnet.arc.network",
    arcChainId: Number(process.env.ARC_CHAIN_ID ?? 5042002),
    arcMainnet,
    arcMainnetRpcUrl:
      process.env.ARC_MAINNET_RPC_URL ?? "https://rpc.mainnet.arc.io",
    // Dogfood F1: rail RPC must match the advertised chain — the shared
    // ARC_RPC_URL is the venue RPC (mainnet on prod), which made every
    // testnet verify_unavailable. blockdaemon = proven reachable from fly.
    arcSelfSettleRpcUrl:
      process.env.ARC_SELF_SETTLE_RPC_URL ??
      (Number(process.env.ARC_CHAIN_ID ?? 5042002) === 5042
        ? "https://rpc.blockdaemon.mainnet.arc.io"
        : "https://rpc.blockdaemon.testnet.arc.io"),
    arcEvaluatorKey,
    attestation,
    oracleAgentId: process.env.ARC_ORACLE_AGENT_ID,
    sellerAddress: sellerAddress ?? "",
    arcPrivateKey,
    platformFeeBps: Number(process.env.CIRCLE_PLATFORM_FEE_BPS ?? 0),
    treasuryAddress: process.env.CIRCLE_TREASURY_ADDRESS,
  };
  if (circlePayments.platformFeeBps > 0 && !circlePayments.treasuryAddress) {
    errors.push(
      "CIRCLE_TREASURY_ADDRESS required when CIRCLE_PLATFORM_FEE_BPS > 0",
    );
  }
  return circlePayments;
}
