# EPIC-240 evidence — synthetic measurement + lineage prodseed

These files make the SLICE-240-5 dogfood independently checkable without
access to our infrastructure or any private key. Everything here is explicit
**DEVIN-TEST synthetic data**. It is not a real-sensor claim and not proof of
physical custody conditions.

## What is here

| file | content |
|---|---|
| `prodseed-report.json` | full machine-readable live run report: shipment ids, measurement ingests/digests, trust levels, commitment ids, tx hashes |
| `measurement-artifact-prodseed-seq-{1..6}.canonical-json.base64` | base64 of the exact canonical measurement artifact bytes fetched from the public content-addressed artifact endpoint (base64 preserves byte-exactness without key-shaped hex false positives) |
| `measurement-ingest-prodseed-seq-6.json` | redacted positive-ingest proof for the SLICE-240-8 production re-verification (sequence 6; no transport signatures or key material) |
| `verify-measurement-artifacts.mts` | offline verifier for artifact digests, EIP-191 signer recovery, registry address, synthetic marker, and sequence/prevHash chain |
| `measurement-artifact-verification.json` | captured output of that verifier — `allPass: true` |
| `commitment-artifact-prodseed-split-{a,b}.json` | sealed StateTransitionCommitment artifacts for the two split-child custody transitions |
| `anchor-verification-prodseed-split-{a,b}.json` | independent chain receipt checks — `memoId`, `memoData`, `sealedField` all true |
| `prod-public-replay-checks.json` | external read-only checks of the prod replay vitrine, measurement blocks, leak scan, and evidenceRoot cross-check |
| `cloud-devin-prod-verify-report-2026-12-03.notify` / `cloud-devin-prod-reverify-report-2026-12-03.notify` | independent cloud Devin production verification and targeted post-remediation re-verification reports |
| `prod-verification-remediation-240-8.md` | SLICE-240-8 finding-by-finding remediation/re-verification summary |

## Independent verification

From `hackathon/server`:

```bash
# 1. Measurement artifacts: digest/signature/sequence chain, no DB access.
bun docs/EPIC-240/evidence/verify-measurement-artifacts.mts

# 2. Commitment anchors on Arc testnet.
ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-240/evidence/commitment-artifact-prodseed-split-a.json \
  0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815

ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io \
  bun scripts/verify-commitment-anchor.ts \
  docs/EPIC-240/evidence/commitment-artifact-prodseed-split-b.json \
  0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3
```

Expected measurement verifier result: `allPass: true`, recovered signer
`0x4FA799165bc11E0571829C6fDfc290d9c7425f45`, sequence/prevHash chain 1→6.
Expected anchor checker result for both commitments:
`"memoId": true, "memoData": true, "sealedField": true`.

## Caveats

- Anchors are on Arc **testnet**; the code path and persistence were prod.
- Measurement observations are synthetic DEVIN-TEST data generated for the
  dogfood. The signing key is only a test-device key; no real hardware or
  physical-sensor provenance is claimed.
- Custody econ-events were written through the shipment helpers with
  InMemoryHopExecutor. They are process dogfood facts, not escrow-spend proof.
- Public audit wording remains: **parallel Devin audit passed; Arc/external
  confirmation pending** (residual audit debt under D-240-Q19).
