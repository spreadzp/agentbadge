/**
 * SLICE-237-5 / D-237-Q3: manual reanimate of a commitment anchor —
 * `bun scripts/process-anchor-retry.ts <commitmentId>` resets a
 * pending/failed_final row's attempt budget and runs ONE send attempt
 * inline via the ops authority (ARC_OPS_KEY → mkEoaSend, same seam as
 * the EaaS anchorer). Further failures leave the row pending for the
 * scheduled chain / next resumePending — never a silent infinite loop.
 *
 * Stores default to the prod JSON files (.data/process-commitments.json
 * + .data/process-commitment-anchors.json); memo/chain from the venue
 * network env — same resolution as the server wiring.
 */
import { resolveVenueNetwork, publicClient } from "../src/server/lib/venue/chain";
import { arcChainFor } from "../src/server/lib/marketplace/chain";
import { getConfig } from "../src/config/env";
import { keyWallet, opsKey } from "../src/server/lib/eaas/keys";
import { mkEoaSend } from "../src/server/lib/eaas/anchor";
import { createJsonCommitmentStore } from "../src/server/lib/process/commitment/store";
import { createJsonCommitmentAnchorStore } from "../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../src/server/lib/process/commitment/anchor-outbox";
import { createCommitmentSigner } from "../src/server/lib/process/commitment/commitment-signer";
import {
  commitmentProjector,
  getTransitionProjectionStore,
} from "../src/server/lib/process/commitment/projection";
import { createFindAnchor } from "../src/server/lib/verify/find-anchor";

const commitmentId = process.argv[2];
if (!commitmentId) {
  console.error("usage: bun scripts/process-anchor-retry.ts <commitmentId>");
  process.exit(1);
}

const net = resolveVenueNetwork();
const chain = arcChainFor(
  getConfig().bstock?.arcNetwork ?? net.chain.caip2,
);
const read = publicClient(net);
const ops = keyWallet(opsKey(), chain, net.chain.rpcUrl);
if (!ops.wallet || !ops.account) {
  console.error("ARC_OPS_KEY missing — ops authority required for anchors");
  process.exit(1);
}
const send = mkEoaSend({
  wallet: ops.wallet,
  account: ops.account,
  read,
  chain,
});

const anchors = createJsonCommitmentAnchorStore();
const commitments = createJsonCommitmentStore();
// 237-10 F-3: the signature leg is mandatory — the retry derives the
// expected signer from ARC_VERDICT_SIGNER_KEY (same key the artifact
// was sealed with), not from the ops EOA that pays the gas.
const signerKey = process.env.ARC_VERDICT_SIGNER_KEY;
if (!signerKey) {
  console.error(
    "ARC_VERDICT_SIGNER_KEY missing — integrity gate needs the expected signer",
  );
  process.exit(1);
}
const expectedSigner = createCommitmentSigner(signerKey, chain.id).address;
const anchorer = createCommitmentAnchorer({
  store: anchors,
  artifacts: commitments,
  memo: net.memo,
  selfAddress: ops.account.address,
  send,
  expectedSigner,
  chainId: chain.id,
  // F-4 heal path — chain lookup before a resend; expectedSender pins
  // the lookup to OUR sender so a squatter's memo can't shadow it.
  findAnchor: createFindAnchor({
    read,
    memo: net.memo,
    expectedSender: ops.account.address,
    // N-3: bound the scan — 1M blocks covers days of relay history on
    // Hedera testnet without a genesis walk.
    lookbackBlocks: 1_000_000n,
  }),
  // 237-6 hook: a manual retry that confirms still refreshes the
  // projection row (missing row warns inside onAnchor — never fatal).
  onAnchored: (rec) =>
    commitmentProjector(getTransitionProjectionStore()).onAnchor(rec),
});

const res = await anchorer.retry(commitmentId);
console.log(
  JSON.stringify(
    { commitmentId, network: net.name, ...res },
    null,
    2,
  ),
);
// N-16: onAnchored is fire-and-forget inside the engine — let the
// microtask chain (→ prisma write) settle before exit or the
// projection refresh is silently lost.
await new Promise((r) => setTimeout(r, 500));
if (!res.ok) process.exit(2);
