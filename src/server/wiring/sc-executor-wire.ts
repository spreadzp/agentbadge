/**
 * SLICE-245-10: supply-chain chain-executor wiring — own module per
 * max-lines. The contour is INDEPENDENT of ARC_NETWORK and of the
 * venue role keys: prod venue signs on mainnet, the dogfood escrow
 * runs arc-testnet with SC-scoped keys (chainId pin enforced by the
 * config loader; the ref contract requires client!=provider!=evaluator).
 */
import { privateKeyToAccount } from "viem/accounts";
import { getConfig } from "../../config/env";
import { Erc8183HopExecutor } from "../lib/econ-ledger/supply-chain/executor";
import type { HopJobExecutor } from "../lib/econ-ledger/supply-chain/types";
import { resolveVenueNetwork } from "../lib/venue/chain";
import { opsKey } from "../lib/eaas/keys";

/**
 * Build the chain executor for the configured contour. Undefined when
 * the section is absent — settle then refuses SC_EXECUTOR_UNCONFIGURED
 * (the audit-gate default, unchanged). Throws at wire time on a
 * contour that cannot sign correctly — boot/deploy must surface a
 * misconfigured escrow, not the first settle.
 */
export function wireScExecutor(): HopJobExecutor | undefined {
  const sc = getConfig().processRuntime?.scExecutor;
  if (!sc) return undefined;
  const base = resolveVenueNetwork("testnet");
  // One endpoint for reads AND writes (245-10 dogfood finding): the
  // executor sends through the constructor rpcUrl but decodes receipts
  // through net.chain.rpcUrl — a split contour reads testnet txs from
  // the wrong node. The SC rpc wins over whatever the venue contour
  // resolved, consistently.
  const net = {
    ...base,
    chain: { ...base.chain, rpcUrl: sc.rpcUrl ?? base.chain.rpcUrl },
  };
  const ops = opsKey();
  const opsAddr = ops ? privateKeyToAccount(ops).address : undefined;
  const providerAddr = sc.providerKey
    ? privateKeyToAccount(sc.providerKey).address
    : undefined;
  const evaluatorAddr = sc.evaluatorKey
    ? privateKeyToAccount(sc.evaluatorKey).address
    : undefined;
  const evaluator = sc.evaluator ?? evaluatorAddr;
  if (!evaluator) {
    throw new Error(
      "PROCESS_SC_EXECUTOR: no evaluator — set PROCESS_SC_EVALUATOR_KEY or PROCESS_SC_EVALUATOR",
    );
  }
  // The ref contract enforces distinctness onchain; catching a violation
  // here turns a revert mystery into a boot-time config error. Client
  // is the ops EOA (sendAsRole("client") falls back to opsKey).
  const roles: Array<[string, `0x${string}` | undefined]> = [
    ["client(ops)", opsAddr],
    ["provider", providerAddr],
    ["evaluator", evaluator],
  ];
  const seen = new Map<string, string>();
  for (const [role, addr] of roles) {
    if (addr === undefined) continue;
    const key = addr.toLowerCase();
    const clash = seen.get(key);
    if (clash) {
      throw new Error(
        `PROCESS_SC_EXECUTOR: ${role} and ${clash} share EOA ${addr} — ` +
        `the ref contract requires client != provider != evaluator`,
      );
    }
    seen.set(key, role);
  }
  return new Erc8183HopExecutor(
    net,
    sc.usdcToken,
    sc.rpcUrl ?? net.chain.rpcUrl,
    evaluator,
    (provider) =>
      sc.providerKey &&
      providerAddr &&
      provider.toLowerCase() === providerAddr.toLowerCase()
        ? sc.providerKey
        : undefined,
    sc.evaluatorKey,
  );
}
