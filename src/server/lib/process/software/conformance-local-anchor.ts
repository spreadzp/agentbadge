/** SLICE-241-3: deterministic local anchor through the EPIC-237 outbox code. */
import { commitmentMemoId } from "../commitment/anchor";
import { createMemoryCommitmentAnchorStore } from "../commitment/anchor-store";
import { createCommitmentAnchorer } from "../commitment/anchor-outbox";
import type { StateTransitionCommitment } from "../commitment/artifact";
import { sha256Utf8 } from "./conformance-fixture-run";
import type {
  SoftwareConformanceDeps,
  SoftwareLocalAnchorEvidence,
} from "./conformance-types";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

/**
 * Runs the real 237 commitment anchorer with an explicit mock send. The
 * resulting txHash is a deterministic local reference, not a chain claim;
 * blockNumber zero + mode marker make that machine-visible.
 */
export async function anchorLocally(
  artifact: StateTransitionCommitment,
  deps: SoftwareConformanceDeps,
  recordedAt: string,
): Promise<SoftwareLocalAnchorEvidence> {
  const anchorStore = createMemoryCommitmentAnchorStore();
  const scheduled: (() => void)[] = [];
  let notify: (record: { status: string }) => void = () => undefined;
  const anchored = new Promise<{ status: string }>((resolve) => {
    notify = resolve;
  });
  const anchorer = createCommitmentAnchorer({
    store: anchorStore,
    artifacts: {
      get: (commitmentId) =>
        commitmentId === artifact.commitmentId.value
          ? { artifact, storedAt: recordedAt }
          : undefined,
    },
    memo: ZERO_ADDRESS,
    selfAddress: ZERO_ADDRESS,
    send: async ({ data }) => ({
      txHash: sha256Utf8(`local-software-anchor:${data}`) as `0x${string}`,
      blockNumber: 0n,
    }),
    retries: 1,
    backoffMs: 0,
    schedule: (fn) => scheduled.push(fn),
    expectedSigner: deps.signer.address,
    chainId: deps.signer.chainId,
    findAnchor: async () => null,
    onAnchored: (record) => {
      notify(record);
    },
  });
  anchorer.enqueue(artifact);
  scheduled.shift()?.();
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => reject(new Error("local anchor did not complete")), 2_000);
  });
  try {
    await Promise.race([anchored, timeout]);
  } finally {
    clearTimeout(timeoutTimer);
  }
  await anchorer.drainNotify();
  const record = anchorStore.get(artifact.commitmentId.value);
  if (!record || record.status !== "anchored" || !record.txHash || !record.blockNumber) {
    throw new Error("local anchor record missing confirmation proof");
  }
  return {
    anchorType: "local",
    status: "anchored",
    commitmentId: artifact.commitmentId.value,
    artifactHash: artifact.artifactHash.value,
    reference: commitmentMemoId(artifact.commitmentId.value),
    memoId: commitmentMemoId(artifact.commitmentId.value),
    recordedAt,
    txHash: record.txHash,
    blockNumber: record.blockNumber,
    mode: "mock-send-no-chain",
  };
}
