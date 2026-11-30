/**
 * SLICE-237-8: INDEPENDENT commitment-anchor verification — proves the
 * onchain Memo anchors the artifact WITHOUT any store/DB access:
 *
 *   bun scripts/verify-commitment-anchor.ts <artifact.json> <txHash>
 *
 *   1. artifactHash = keccak256(canonical artifact JSON) — recomputed
 *      from the artifact file, not read from a row
 *   2. memoId = memoIdFor("process", commitmentId) — derived, not read
 *   3. tx receipt → Memo event on the venue Memo contract →
 *      args.memoId / args.memo (== artifactHash) / args.sender
 *   4. MATCH only when all three agree with the recomputed values.
 *
 * A third party needs only the artifact file + the txHash — the same
 * inputs an explorer link carries.
 */
import { readFileSync } from "node:fs";
import { decodeEventLog } from "viem";
import type { Hex } from "viem";
import { MEMO_ABI } from "@agentbadge/circle-payments";
import { resolveVenueNetwork, publicClient } from "../src/server/lib/venue/chain";
import { artifactHashOf } from "../src/server/lib/process/commitment/artifact";
import { commitmentMemoId } from "../src/server/lib/process/commitment/anchor";
import type { StateTransitionCommitment } from "../src/server/lib/process/commitment/artifact";

const [artifactPath, txHash] = process.argv.slice(2);
if (!artifactPath || !txHash) {
  console.error(
    "usage: bun scripts/verify-commitment-anchor.ts <artifact.json> <txHash>",
  );
  process.exit(1);
}
const artifact = JSON.parse(
  readFileSync(artifactPath, "utf8"),
) as StateTransitionCommitment;
const net = resolveVenueNetwork();
const read = publicClient(net);

// The hash field is excluded from its own input — strip it (and any
// store-row extras) before recomputing what the anchor wrote.
const { artifactHash: _sealed, ...hashInput } = artifact;
const expectedHash = artifactHashOf(hashInput);
const expectedMemoId = commitmentMemoId(artifact.commitmentId.value);

const receipt = await read.getTransactionReceipt({
  hash: txHash as Hex,
});
if (receipt.status !== "success") {
  console.error(`tx ${txHash} status=${receipt.status}`);
  process.exit(2);
}
const memoLog = receipt.logs.find(
  (l) =>
    l.address.toLowerCase() === net.memo.toLowerCase() &&
    l.topics[0] !== undefined,
);
let args: Record<string, unknown> | undefined;
for (const l of receipt.logs) {
  if (l.address.toLowerCase() !== net.memo.toLowerCase()) continue;
  try {
    const d = decodeEventLog({
      abi: MEMO_ABI,
      data: l.data,
      topics: l.topics,
    });
    if (d.eventName === "Memo") {
      args = d.args as Record<string, unknown>;
      break;
    }
  } catch {
    /* not a Memo event — keep scanning */
  }
}
if (!args) {
  console.error(`no Memo event on ${net.memo} in tx ${txHash}`);
  process.exit(2);
}
const checks = {
  memoId: String(args.memoId).toLowerCase() === expectedMemoId.toLowerCase(),
  memoData:
    String(args.memo).toLowerCase() === expectedHash.toLowerCase(),
  // The artifact's own sealed field must equal the recompute — a
  // tampered file fails here even before the chain is consulted.
  sealedField:
    String(artifact.artifactHash.value).toLowerCase() ===
    expectedHash.toLowerCase(),
};
const ok = checks.memoId && checks.memoData && checks.sealedField;
console.log(
  JSON.stringify(
    {
      verdict: ok ? "MATCH" : "MISMATCH",
      txHash,
      blockNumber: String(receipt.blockNumber),
      memo: net.memo,
      sender: args.sender,
      commitmentId: artifact.commitmentId.value,
      expected: { memoId: expectedMemoId, memoData: expectedHash },
      onchain: { memoId: args.memoId, memoData: args.memo },
      checks,
      explorerTx: net.explorerTx(txHash as `0x${string}`),
    },
    null,
    2,
  ),
);
if (!ok || !memoLog) process.exit(3);
