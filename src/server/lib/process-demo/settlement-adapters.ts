/**
 * EPIC-260 / SLICE-260-4 — production settlement adapters.
 *   ViemEscrowAdapter   — TaskEscrow over viem: deposit/approve/
 *     release/reclaim + holds(jobRef) + receipts. Same-chain holds
 *     only (xHolds/uint256 cross-chain is out of scope for the demo).
 *   HttpVerifierAdapter — operator-side verifier (O8): POST
 *     {endpoint}/verify with the check input → signed outcome.
 *   createVerdictSigner — EIP-712 over the AgentBadgeReceipt domain
 *     (same EOA family as EPIC-227 receipts).
 * Env wiring (all optional — absent ⇒ null ⇒ honest *_UNCONFIGURED):
 *   PD_ESCROW_ADDRESS contract · PD_ESCROW_RPC_URL (≈BASE_RPC_URL) ·
 *   PD_ESCROW_CHAIN_ID (≈BASE_CHAIN_ID) · PD_ESCROW_OPERATOR_KEY
 *   (≈BASE_OPERATOR_KEY) · PD_VERIFIER_ENDPOINT (+_TOKEN) ·
 *   PD_VERDICT_SIGNER_KEY (≈ARC_RECEIPT_SIGNER_KEY)
 */

import { ethers } from "ethers";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseAbi,
  toBytes,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { buildReceiptDomain } from "../board/task-receipt.js";
import type {
  EscrowAdapter,
  EscrowHoldView,
  EscrowState,
  EscrowReceiptView,
  EscrowTxRef,
  VerifierAdapter,
  VerifierCheckInput,
  VerifierCheckResult,
  VerdictSigner,
} from "./settlement-contracts";

const TASK_ESCROW_ABI = parseAbi([
  "function deposit(bytes32 taskId, address claimer, uint256 amount)",
  "function approveRelease(bytes32 taskId)",
  "function release(bytes32 taskId)",
  "function reclaim(bytes32 taskId)",
  "function holds(bytes32 taskId) view returns (address poster, address claimer, uint256 amount, uint64 timeoutAt, uint64 completedAt, uint8 state)",
]);

/** Solidity enum EscrowState → wire; Cancelled(4) folds into
 *  reclaimed — both mean "closed without payout". */
const HOLD_STATES: readonly EscrowState[] = [
  "none", "held", "released", "reclaimed", "reclaimed",
];

interface ViemClients {
  readContract(args: {
    address: `0x${string}`;
    abi: unknown;
    functionName: string;
    args: readonly unknown[];
  }): Promise<unknown>;
  writeContract(args: {
    address: `0x${string}`;
    abi: unknown;
    functionName: string;
    args: readonly unknown[];
  }): Promise<`0x${string}`>;
  waitForTransactionReceipt(args: { hash: `0x${string}` }): Promise<{
    status: string;
    blockNumber: bigint;
  }>;
  getTransactionReceipt(args: { hash: `0x${string}` }): Promise<{
    status: string;
    blockNumber: bigint;
  } | null>;
  getBlockNumber(): Promise<bigint>;
  getChainId(): Promise<number>;
}

export class ViemEscrowAdapter implements EscrowAdapter {
  constructor(
    private readonly client: ViemClients,
    private readonly contract: `0x${string}`,
    private readonly chainLabel: string,
    private readonly poster: string,
  ) {}

  private async write(
    fn: "deposit" | "approveRelease" | "release" | "reclaim",
    args: readonly unknown[],
  ): Promise<EscrowTxRef> {
    const txHash = await this.client.writeContract({
      address: this.contract,
      abi: TASK_ESCROW_ABI,
      functionName: fn,
      args,
    });
    const rc = await this.client.waitForTransactionReceipt({
      hash: txHash,
    });
    if (rc.status !== "success") {
      throw new Error(`${fn} reverted on-chain (${txHash})`);
    }
    return { txHash };
  }

  deposit(input: {
    jobRef: string;
    claimer: string;
    amountAtomic: string;
  }): Promise<EscrowTxRef> {
    return this.write("deposit", [
      input.jobRef,
      input.claimer,
      BigInt(input.amountAtomic),
    ]);
  }


  approveRelease(input: { jobRef: string }): Promise<EscrowTxRef> {
    return this.write("approveRelease", [input.jobRef]);
  }

  release(input: { jobRef: string }): Promise<EscrowTxRef> {
    return this.write("release", [input.jobRef]);
  }

  reclaim(input: { jobRef: string }): Promise<EscrowTxRef> {
    return this.write("reclaim", [input.jobRef]);
  }

  async hold(jobRef: string): Promise<EscrowHoldView> {
    // S10: Arc proxy decodes holds() as a bare tuple — read both shapes.
    const raw = (await this.client.readContract({
      address: this.contract,
      abi: TASK_ESCROW_ABI,
      functionName: "holds",
      args: [jobRef],
    })) as unknown;
    const o = raw as {
      poster?: string; claimer?: string; amount?: bigint;
      timeoutAt?: bigint; completedAt?: bigint; state?: number;
    };
    const t = raw as readonly [string, string, bigint, bigint, bigint, number];
    return {
      state: HOLD_STATES[o.state ?? t[5]] ?? "none",
      approved: (o.completedAt ?? t[4]) > 0n,
      poster: o.poster ?? t[0],
      claimer: o.claimer ?? t[1],
      amountAtomic: (o.amount ?? t[2]).toString(),
      timeoutAt: Number(o.timeoutAt ?? t[3]),
    };
  }

  async receipt(txHash: string): Promise<EscrowReceiptView | null> {
    let rc;
    try {
      rc = await this.client.getTransactionReceipt({
        hash: txHash as `0x${string}`,
      });
    } catch {
      return null; // RPC unreachable → UNVERIFIED, never "failed"
    }
    if (!rc) return { status: "pending" };
    const head = await this.client.getBlockNumber().catch(() => null);
    return {
      status: rc.status === "success" ? "confirmed" : "reverted",
      blockNumber: Number(rc.blockNumber),
      confirmations:
        head !== null ? Number(head - rc.blockNumber) + 1 : undefined,
    };
  }

  chainId(): string {
    return this.chainLabel;
  }

  posterAddress(): string | null {
    return this.poster;
  }
}

/** Env-resolved escrow seam — null when unconfigured. */
export function defaultEscrowAdapter(
  env: NodeJS.ProcessEnv,
): EscrowAdapter | null {
  const address = env.PD_ESCROW_ADDRESS;
  const key = env.PD_ESCROW_OPERATOR_KEY ?? env.BASE_OPERATOR_KEY;
  if (!address || !key) return null;
  const rpcUrl =
    env.PD_ESCROW_RPC_URL ?? env.BASE_RPC_URL;
  if (!rpcUrl) return null;
  const chainLabel = env.PD_ESCROW_CHAIN_ID ?? env.BASE_CHAIN_ID ?? "unknown";
  const account = privateKeyToAccount(key as Hex);
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const wallet = createWalletClient({
    account,
    transport: http(rpcUrl),
  });
  const client: ViemClients = {
    readContract: (a) =>
      pub.readContract(a as never) as Promise<unknown>,
    writeContract: (a) => wallet.writeContract(a as never),
    waitForTransactionReceipt: (a) => pub.waitForTransactionReceipt(a),
    getTransactionReceipt: (a) => pub.getTransactionReceipt(a),
    getBlockNumber: () => pub.getBlockNumber(),
    getChainId: () => pub.getChainId(),
  };
  return new ViemEscrowAdapter(
    client,
    address as `0x${string}`,
    chainLabel,
    account.address,
  );
}

// ─── Independent verifier (O8 — operator-side service) ────────────

export class HttpVerifierAdapter implements VerifierAdapter {
  constructor(
    private readonly endpoint: string,
    private readonly token?: string,
  ) {}

  async verify(input: VerifierCheckInput): Promise<VerifierCheckResult> {
    // S8/M15: an unbounded fetch hangs the verdict forever — same
    // 15s cap as the provider adapters.
    const res = await fetch(`${this.endpoint}/verify`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`verifier responded ${res.status}`);
    }
    const body = (await res.json()) as VerifierCheckResult;
    if (body.outcome !== "APPROVE" && body.outcome !== "REJECT") {
      throw new Error(`verifier outcome invalid: ${body.outcome}`);
    }
    return body;
  }
}

/** Env-resolved verifier seam — null when unconfigured. */
export function defaultVerifierAdapter(
  env: NodeJS.ProcessEnv,
): VerifierAdapter | null {
  const endpoint = env.PD_VERIFIER_ENDPOINT;
  if (!endpoint) return null;
  return new HttpVerifierAdapter(endpoint, env.PD_VERIFIER_TOKEN);
}

// ─── Verdict signer seam ──────────────────────────────────────────

const VERDICT_TYPE = [
  { name: "bodyHash", type: "bytes32" },
  { name: "chainId", type: "uint256" },
] as const;

/** EIP-712 signer for the canonical verdict body hash — same domain
 *  family as EPIC-227 settlement receipts (operator key). */
export function createVerdictSigner(
  privateKey: string,
  chainId: number,
): VerdictSigner {
  const wallet = new ethers.Wallet(privateKey);
  return {
    address: wallet.address,
    async sign(canonicalBody: string) {
      return wallet.signTypedData(
        buildReceiptDomain(chainId),
        { ProcessDemoVerdict: [...VERDICT_TYPE] },
        {
          bodyHash: keccak256(toBytes(canonicalBody)),
          chainId: BigInt(chainId),
        },
      );
    },
  };
}

/** Env-resolved signer — null when no key configured. */
export function defaultVerdictSigner(
  env: NodeJS.ProcessEnv,
): VerdictSigner | null {
  const key =
    env.PD_VERDICT_SIGNER_KEY ?? env.ARC_RECEIPT_SIGNER_KEY;
  if (!key) return null;
  const chainId = Number(
    env.PD_ESCROW_CHAIN_ID ?? env.BASE_CHAIN_ID ?? "0",
  );
  return createVerdictSigner(key, chainId);
}
