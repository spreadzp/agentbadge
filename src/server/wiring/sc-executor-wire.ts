/**
 * SLICE-245-10: supply-chain chain-executor wiring — own module per
 * max-lines. The contour is INDEPENDENT of ARC_NETWORK: prod venue
 * stays on mainnet while the dogfood escrow runs arc-testnet (the
 * chainId pin is enforced by the config loader).
 */
import { privateKeyToAccount } from "viem/accounts";
import { getConfig } from "../../config/env";
import { Erc8183HopExecutor } from "../lib/econ-ledger/supply-chain/executor";
import type { HopJobExecutor } from "../lib/econ-ledger/supply-chain/types";
import { resolveVenueNetwork } from "../lib/venue/chain";
import { serverRoleAddress } from "../lib/venue/lifecycle-sign";
import { opsKey } from "../lib/eaas/keys";

/**
 * Build the chain executor for the configured contour. Undefined when
 * the section is absent — settle then refuses SC_EXECUTOR_UNCONFIGURED
 * (the audit-gate default, unchanged).
 *
 * keyForProvider covers the dogfood posture: hop providers are
 * ops-controlled EOAs, so the ops key signs provider-only calls
 * (setBudget) — but ONLY when the provider address actually derives
 * from that key. A foreign provider never gets signed for.
 */
export function wireScExecutor(): HopJobExecutor | undefined {
  const sc = getConfig().processRuntime?.scExecutor;
  if (!sc) return undefined;
  const net = resolveVenueNetwork("testnet");
  const evaluator =
    sc.evaluator ?? serverRoleAddress("evaluator") ?? undefined;
  if (!evaluator) {
    // Fail-closed at wire time (boot/deploy surfaces it), not at the
    // first settle: the circle deploy reverts on evaluator=0x0.
    throw new Error(
      "PROCESS_SC_EXECUTOR: no evaluator — set PROCESS_SC_EVALUATOR or an ops/evaluator key",
    );
  }
  const ops = opsKey();
  const opsAddr = ops ? privateKeyToAccount(ops).address : undefined;
  return new Erc8183HopExecutor(
    net,
    sc.usdcToken,
    sc.rpcUrl ?? net.chain.rpcUrl,
    evaluator,
    (provider) =>
      ops && opsAddr && provider.toLowerCase() === opsAddr.toLowerCase()
        ? ops
        : undefined,
  );
}
