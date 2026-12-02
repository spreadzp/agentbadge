/**
 * SLICE-234-46: payment network capability metadata for /api/v1/services.
 * Pure-builder contract — no IO, no runtime accepts mutation.
 */
import { describe, expect, it } from "vitest";
import {
  ARC_MAINNET,
  ARC_TESTNET,
  BASE_SEPOLIA,
} from "@agentbadge/circle-payments";
import type { CirclePaymentsConfig } from "../../src/config/env/types";
import { buildPaymentNetworksMetadata } from "../../src/server/lib/service-catalog/payment-networks";

function circleCfg(
  overrides: Partial<CirclePaymentsConfig> = {},
): CirclePaymentsConfig {
  return {
    enabled: true,
    gateway: false,
    exact: false,
    arc: false,
    identity: false,
    escrow: false,
    gatewayApiUrl: "https://gateway-api-testnet.circle.com",
    arcRpcUrl: "https://rpc.testnet.arc.io",
    arcChainId: 5042002,
    arcMainnet: false,
    arcMainnetRpcUrl: "https://rpc.mainnet.arc.io",
    attestation: false,
    sellerAddress: "0xcdd23d104AA4C10DE65F4DD0571eDfeC0458699d",
    gatewayMinDepositUsd: "0.10",
    platformFeeBps: 0,
    ...overrides,
  };
}

describe("buildPaymentNetworksMetadata", () => {
  it("production-like config exposes canonical Arc mainnet + optional Arc testnet", () => {
    const out = buildPaymentNetworksMetadata(
      circleCfg({
        gateway: true,
        gatewayChains: [ARC_MAINNET],
        exact: false,
        arc: true,
        arcChainId: 5042002,
      }),
    );

    expect(out.network).toBe("eip155:5042");
    expect(out.payment_negotiation).toEqual({
      protocol: "x402",
      canonical_source: "runtime_402_accepts",
      note: "payment_networks is a capability inventory. The exact live accepts[] for a specific endpoint and moment is authoritative only in the HTTP 402 response.",
    });

    const mainnet = out.payment_networks.find((n) => n.id === "eip155:5042");
    expect(mainnet).toMatchObject({
      namespace: "eip155",
      reference: "5042",
      chain_id: 5042,
      name: "Arc",
      environment: "mainnet",
      role: "canonical-production",
      asset: {
        symbol: "USDC",
        address: ARC_MAINNET.usdc,
        decimals: 6,
      },
      schemes: ["exact"],
      rails: ["circle-gateway"],
    });

    const testnet = out.payment_networks.find(
      (n) => n.id === "eip155:5042002",
    );
    expect(testnet).toMatchObject({
      namespace: "eip155",
      reference: "5042002",
      chain_id: 5042002,
      name: "Arc Testnet",
      environment: "testnet",
      role: "optional-testnet",
      asset: {
        symbol: "USDC",
        address: ARC_TESTNET.usdc,
        decimals: 6,
      },
      schemes: ["eip3009-client-broadcast"],
      rails: ["arc-self-settle"],
    });
    expect(out.payment_networks).toHaveLength(2);
  });

  it("without circlePayments config keeps canonical legacy network and empty capabilities", () => {
    const out = buildPaymentNetworksMetadata(undefined);
    expect(out.network).toBe("eip155:5042");
    expect(out.payment_networks).toEqual([]);
    expect(out.payment_negotiation.canonical_source).toBe(
      "runtime_402_accepts",
    );
  });

  it("groups multiple rails/schemes on the same network into one entry", () => {
    const out = buildPaymentNetworksMetadata(
      circleCfg({
        gateway: true,
        gatewayChains: [ARC_TESTNET],
        exact: false,
        arc: true,
        arcChainId: 5042002,
      }),
    );

    const entries = out.payment_networks.filter(
      (n) => n.id === "eip155:5042002",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].schemes).toEqual([
      "exact",
      "eip3009-client-broadcast",
    ]);
    expect(entries[0].rails).toEqual([
      "circle-gateway",
      "arc-self-settle",
    ]);
  });

  it("mirrors default runtime exact/gateway chains without duplicating schemes", () => {
    const out = buildPaymentNetworksMetadata(
      circleCfg({ gateway: true, exact: true, arc: true }),
    );
    const base = out.payment_networks.find((n) => n.id === BASE_SEPOLIA.caip2);
    expect(base).toBeDefined();
    expect(base!.schemes).toEqual(["exact"]);
    expect(base!.rails).toEqual(["circle-gateway", "exact"]);
    expect(base!.role).toBe("optional-testnet");
  });

  it("never emits Hedera entries from Circle payment config", () => {
    const out = buildPaymentNetworksMetadata(
      circleCfg({
        gateway: true,
        gatewayChains: [ARC_MAINNET, ARC_TESTNET],
        exact: true,
        arc: true,
      }),
    );
    expect(
      out.payment_networks.some((n) => n.id.startsWith("hedera:")),
    ).toBe(false);
  });
});
