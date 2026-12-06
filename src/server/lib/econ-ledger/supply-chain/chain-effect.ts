/** SLICE-234-51: pre-broadcast chain-effect recovery hints. The process
 *  journal transports these entries; this module owns their supply-chain
 *  schema and the fail-closed recovery predicate. */
import { keccak256, type Hex, type PublicClient } from "viem";

import type { SignedBroadcastIntent } from "../../venue/lifecycle-sign";
import { ShipmentEvidenceUnavailableError } from "./state";

export interface ChainEffectIntent {
  operationKey: string;
  jobId: string;
  action: "submit" | "complete";
  signedTxHash: Hex;
  sender: `0x${string}`;
  chainId: number;
  nonce?: number;
  payloadDigest: Hex;
  recordedAt: string;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

export function parseChainEffectIntents(input: unknown[] | undefined): ChainEffectIntent[] {
  return (input ?? []).filter((v): v is ChainEffectIntent => {
    if (typeof v !== "object" || v === null) return false;
    const r = v as Record<string, unknown>;
    return typeof r.operationKey === "string" &&
      typeof r.jobId === "string" &&
      (r.action === "submit" || r.action === "complete") &&
      typeof r.signedTxHash === "string" && HEX32.test(r.signedTxHash) &&
      typeof r.sender === "string" && ADDR.test(r.sender) &&
      typeof r.chainId === "number" &&
      typeof r.payloadDigest === "string" && HEX32.test(r.payloadDigest) &&
      typeof r.recordedAt === "string";
  });
}

export function intentFromBroadcast(args: {
  operationKey: string;
  jobId: string;
  action: "submit" | "complete";
  chainId: number;
  broadcast: SignedBroadcastIntent;
}): ChainEffectIntent {
  return {
    operationKey: args.operationKey,
    jobId: args.jobId,
    action: args.action,
    signedTxHash: args.broadcast.hash,
    sender: args.broadcast.sender,
    chainId: args.chainId,
    ...(args.broadcast.nonce !== undefined ? { nonce: args.broadcast.nonce } : {}),
    payloadDigest: keccak256(args.broadcast.data),
    recordedAt: new Date().toISOString(),
  };
}

/** Fail closed when a previous intent for this exact action is not proven
 *  reverted. Pending/missing/successful receipts all forbid blind resubmit:
 *  pending/missing are unknown, success means the effect may already be
 *  committed even if a stale job read still shows the pre-action state. */
export async function assertNoUnresolvedIntent(args: {
  client: PublicClient;
  intents: ChainEffectIntent[];
  operationKey: string;
  jobId: string;
  action: "submit" | "complete";
  chainId: number;
}): Promise<void> {
  const matches = args.intents.filter((i) =>
    i.operationKey === args.operationKey &&
    i.jobId === args.jobId &&
    i.action === args.action &&
    i.chainId === args.chainId,
  );
  const latest = matches.at(-1);
  if (!latest) return;
  let status: "success" | "reverted";
  try {
    const receipt = await args.client.getTransactionReceipt({ hash: latest.signedTxHash });
    status = receipt.status;
  } catch (err) {
    throw new ShipmentEvidenceUnavailableError(
      `existing ${args.action} intent ${latest.signedTxHash} for job ${args.jobId} is unresolved ` +
      `(signed/pending/dropped cannot be distinguished): ${err instanceof Error ? err.message : err}`,
    );
  }
  if (status === "reverted") return;
  throw new ShipmentEvidenceUnavailableError(
    `existing ${args.action} intent ${latest.signedTxHash} for job ${args.jobId} mined successfully ` +
    `but current chain reads still require ${args.action} — reconcile instead of blind resubmit`,
  );
}

/** Hook factory: absent recorder means the caller is outside the journaled
 *  runtime contour and gets legacy behavior; a present recorder must land
 *  before broadcast or the send aborts. */
export function recordIntentBeforeBroadcast(args: {
  operationKey: string;
  jobId: string;
  action: "submit" | "complete";
  chainId: number;
  record?: (intent: unknown) => Promise<boolean>;
}) {
  return async (broadcast: SignedBroadcastIntent): Promise<void> => {
    if (!args.record) return;
    const landed = await args.record(intentFromBroadcast({ ...args, broadcast }));
    if (!landed) {
      throw new ShipmentEvidenceUnavailableError(
        `pre-broadcast chain-effect intent for job ${args.jobId} ${args.action} was not durable — broadcast refused`,
      );
    }
  };
}

export function chainEffectRecovery(
  opts: { idempotencyKey?: string; intents?: unknown[]; record?: (intent: unknown) => Promise<boolean> } | undefined,
  jobId: string,
  chainId: number,
) {
  return {
    operationKey: opts?.idempotencyKey ?? `job:${jobId}`,
    jobId,
    chainId,
    intents: parseChainEffectIntents(opts?.intents),
    ...(opts?.record ? { record: opts.record } : {}),
  };
}
