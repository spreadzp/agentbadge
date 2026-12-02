/**
 * SLICE-234-46: payment-network capability metadata for /api/v1/services.
 *
 * Pure builder — input is the already-loaded CirclePaymentsConfig, output is
 * a serializable capability inventory. It intentionally does NOT construct
 * per-endpoint accepts[]: runtime 402 responses remain the only authoritative
 * payment negotiation document.
 */
import {
  ARC_TESTNET,
  BASE_SEPOLIA,
  getChain,
  type SupportedChain,
} from "@agentbadge/circle-payments";
import type { CirclePaymentsConfig } from "../../../config/env/types";

export const CANONICAL_PAYMENT_NETWORK = "eip155:5042";

export type PaymentNetworkEnvironment =
  | "mainnet"
  | "testnet"
  | "devnet"
  | "unknown";

export type PaymentNetworkRole =
  | "canonical-production"
  | "additional-production"
  | "optional-testnet"
  | "experimental-testnet";

export interface PaymentNetworkAsset {
  symbol: string;
  address?: string;
  token_id?: string;
  decimals?: number;
}

export interface PaymentNetworkCapability {
  id: string;
  namespace: string;
  reference: string;
  chain_id?: number;
  name: string;
  environment: PaymentNetworkEnvironment;
  role: PaymentNetworkRole;
  asset: PaymentNetworkAsset;
  schemes: string[];
  rails: string[];
}

export interface PaymentNegotiationMetadata {
  protocol: "x402";
  canonical_source: "runtime_402_accepts";
  note: string;
}

export interface PaymentNetworksMetadata {
  /** Deprecated-compatible legacy scalar: canonical production network. */
  network: typeof CANONICAL_PAYMENT_NETWORK;
  payment_networks: PaymentNetworkCapability[];
  payment_negotiation: PaymentNegotiationMetadata;
}

export const PAYMENT_NEGOTIATION_METADATA: PaymentNegotiationMetadata = {
  protocol: "x402",
  canonical_source: "runtime_402_accepts",
  note: "payment_networks is a capability inventory. The exact live accepts[] for a specific endpoint and moment is authoritative only in the HTTP 402 response.",
};

function splitCaip2(id: string): { namespace: string; reference: string } {
  const idx = id.indexOf(":");
  if (idx === -1) return { namespace: "unknown", reference: id };
  return { namespace: id.slice(0, idx), reference: id.slice(idx + 1) };
}

function environmentFor(chain: SupportedChain): PaymentNetworkEnvironment {
  const name = chain.name.toLowerCase();
  if (name.includes("testnet") || name.includes("sepolia")) return "testnet";
  if (name.includes("devnet")) return "devnet";
  return "mainnet";
}

function roleFor(
  chain: SupportedChain,
  environment: PaymentNetworkEnvironment,
): PaymentNetworkRole {
  if (chain.caip2 === CANONICAL_PAYMENT_NETWORK) return "canonical-production";
  if (environment === "mainnet") return "additional-production";
  if (environment === "testnet") return "optional-testnet";
  return "experimental-testnet";
}

function capabilityFor(chain: SupportedChain): PaymentNetworkCapability {
  const { namespace, reference } = splitCaip2(chain.caip2);
  const environment = environmentFor(chain);
  return {
    id: chain.caip2,
    namespace,
    reference,
    ...(namespace === "eip155" ? { chain_id: chain.chainId } : {}),
    name: chain.name,
    environment,
    role: roleFor(chain, environment),
    asset: {
      symbol: "USDC",
      address: chain.usdc,
      decimals: chain.usdcDecimals,
    },
    schemes: [],
    rails: [],
  };
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * Mirror the network/scheme coverage of `buildAccepts` without constructing
 * accepts or touching runtime payment behavior. Rail labels are capability
 * labels, not scheme ids: Circle Gateway and vanilla exact both use the x402
 * `exact` scheme but are different settlement rails.
 */
export function buildPaymentNetworksMetadata(
  cfg: CirclePaymentsConfig | undefined,
): PaymentNetworksMetadata {
  const byNetwork = new Map<string, PaymentNetworkCapability>();

  const add = (
    chain: SupportedChain | undefined,
    scheme: string,
    rail: string,
  ): void => {
    if (!chain) return;
    let entry = byNetwork.get(chain.caip2);
    if (!entry) {
      entry = capabilityFor(chain);
      byNetwork.set(chain.caip2, entry);
    }
    addUnique(entry.schemes, scheme);
    addUnique(entry.rails, rail);
  };

  if (cfg?.enabled) {
    // Gateway batch rail — mirror packages/circle-payments router defaults.
    // The Arc testnet gateway entry is gated by the Arc rail in buildAccepts.
    if (cfg.gateway) {
      const chains = cfg.gatewayChains ?? [BASE_SEPOLIA, ARC_TESTNET];
      for (const chain of chains) {
        if (chain === ARC_TESTNET && !cfg.arc) continue;
        add(chain, "exact", "circle-gateway");
      }
    }

    // Vanilla exact rail — package default is Base Sepolia. The server config
    // currently has no exactChains override, matching createCirclePaymentsRuntime.
    if (cfg.exact !== false) {
      add(BASE_SEPOLIA, "exact", "exact");
    }

    // Arc self-settle rail — env chain id when known, package fallback otherwise.
    if (cfg.arc) {
      add(
        getChain(cfg.arcChainId) ?? ARC_TESTNET,
        "eip3009-client-broadcast",
        "arc-self-settle",
      );
    }
  }

  return {
    network: CANONICAL_PAYMENT_NETWORK,
    payment_networks: [...byNetwork.values()],
    payment_negotiation: { ...PAYMENT_NEGOTIATION_METADATA },
  };
}
