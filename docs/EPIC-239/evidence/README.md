# EPIC-239 evidence — independently verifiable commitment artifacts

These files exist so a third party can verify the anchored lineage
commitments WITHOUT access to our infrastructure (cloud-verify finding
F2: artifacts must travel with the repo, not live on a host's `.data`).

## What is here

| file | run | content |
|---|---|---|
| `commitment-artifact-prodseed-split-{a,b}.json` | prod-seed 2026-12-03 (executed inside the prod machine against prod PG) | sealed StateTransitionCommitment for the custody transition of split children of `devin-test-239-prodseed-1` |
| `commitment-artifact-devrun-split-{a,b}.json` | dev-run 2026-12-03 (dev Postgres) | same for `devin-test-239-1796299294848` |
| `prodseed-report.json` / `devrun-report.json` | machine-readable full run reports | split conservation, lineage tree, commitment ids, txHashes |

## Independent verification (no trust in us required)

```bash
# prod-seed split-a — anchored from inside the prod runtime
cd hackathon/server
ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-239/evidence/commitment-artifact-prodseed-split-a.json \
  0x09d422d94fc652ba71dea966fb94f390521dbe37f5371fbb7a2357c6e4574437

# prod-seed split-b
ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-239/evidence/commitment-artifact-prodseed-split-b.json \
  0xe24e8f8ceb12abd210e32634528aae42951720e852e8a131b226313e8449241d

# dev-run split-a / split-b
ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-239/evidence/commitment-artifact-devrun-split-a.json \
  0x028dfabea7b01d61523dd04e18b361388261e1aa4f1d6f28bf5b56705a13e0bf

ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-239/evidence/commitment-artifact-devrun-split-b.json \
  0x6ac6caaeb55bbc7aed4f538aab01426eb4844fe63fafaf0a60c8af3bbebb2e1d
```

Expected for each: `"memoId": true, "memoData": true, "sealedField": true`.
Verified 2026-12-03: all four artifacts pass all three checks.

The checker recomputes artifactHash from the file, derives memoId from the
commitmentId, and reads the Memo event straight from the chain receipt —
no store/DB access involved.

## Caveats

- Anchors are on Arc **testnet**; the pipeline code path is the production one.
- Custody events were written with InMemoryHopExecutor (process dogfood, no
  escrow-spend claim); the onchain proof is the commitment memo anchor.
- Arc Studio confirm audit is deferred audit debt (decision D-239-Q7).
