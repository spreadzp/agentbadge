# SLICE-240-5 e2e measurement+lineage dogfood — live verification evidence (2026-12-03)

## Run

`bun scripts/measurement-lineage-e2e-dogfood.ts --live --yes --shipment-id=devin-test-240-prodseed-1`
executed inside the production Fly machine against prod PostgreSQL. The deployed runtime was
`gitCommit=0a2bb101`; SLICE-240-5 commit `3a98adff` is an ancestor of that commit. The run wrote only
DEVIN-TEST-marked shipment/measurement data and spent only Arc testnet anchor gas.

Machine-readable report: `prodseed-report.json`.

## Green path

1. Parent batch `devin-test-240-prodseed-1` registered as a strict physical-batch AssetRef and written
   through canonical custody econ-events.
2. `splitAsset` 400kg → 250kg (`-split-a`) + 150kg (`-split-b`), conservation enforced, lineage rebuild
   bit-stable (`rebuildBitStable: true`).
3. Five signed synthetic temperature observations ingested through the real 240-1 service path:
   strict sequence/prevHash chain 1→5, artifact reread digest checks passed.
4. Temperature EvidenceRefs were present in child handoff payloads. For both children, the commitment
   `evidenceRoot` exactly matches the root recomputed from the public replay handoff evidence hashes
   (`prod-public-replay-checks.json`).
5. TransitionCandidate verification was ACCEPTED for both children; two StateTransitionCommitment
   artifacts were sealed and anchored on Arc testnet.
6. External public replay checks passed: parent has lineage with two children; parent/children expose
   measurement rows with `verificationStatus=verified-artifact-and-accepted-ingest`,
   `assessedTrustLevel=SIGNED_DEVICE`, and explicit `testDataMarker=DEVIN-TEST`; measurement-block leak
   scan is clean.

## Measurement chain

| seq | shipment | value | artifact digest |
|---:|---|---:|---|
| 1 | `devin-test-240-prodseed-1` | -2.500 Cel | `0x62a9ad2c0b38c1e50a91ca323a9b0607b6aef1cc895e94b759bd436f6bfde2d5` | <!-- secret-scan:allow -->
| 2 | `devin-test-240-prodseed-1-split-a` | -2.400 Cel | `0xdf84cd3b9cba952344373133568444fba9ee7bb49037fd06ef0fab12a44c43db` | <!-- secret-scan:allow -->
| 3 | `devin-test-240-prodseed-1-split-a` | -2.375 Cel | `0xd106fda53989b8cd58329dd41b7cbdb89a2ab7ce217a043816e53b3d75481f69` | <!-- secret-scan:allow -->
| 4 | `devin-test-240-prodseed-1-split-b` | -1.900 Cel | `0x4df8b5e7a8311969d7d93384a49ba9ca269725b957ee4c256f398dfaa19577e9` | <!-- secret-scan:allow -->
| 5 | `devin-test-240-prodseed-1-split-b` | -1.875 Cel | `0xad60b8aa30f9dcb294d057c6fb85932b535de5ef797c9b0bb29ec019853049b1` | <!-- secret-scan:allow -->

Synthetic device serial: `devin-test-240-synthetic-temp-01`; signing address:
`0x4FA799165bc11E0571829C6fDfc290d9c7425f45`. Offline verification output:
`measurement-artifact-verification.json` — all artifact digests match, every EIP-191 signature recovers
to the registered synthetic device address, and every `previousRecordHash` matches the prior artifact digest.

## Onchain anchors (Arc testnet)

| child | commitmentId | txHash | block |
|---|---|---|---|
| split-a | `0x1f2f1f0215192269f67f1d4c9e39efd656deb8773ec2b552df7b9a8135261780` | [`0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815`](https://testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815) | 75420183 |
| split-b | `0xd39664a7be55e96b9fadcae641ac273ce1585367fc8c57cc8e54b1c1a628dd12` | [`0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3`](https://testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3) | 75420230 |

Independent checker output: `anchor-verification-prodseed-split-{a,b}.json` — for both,
`memoId/memoData/sealedField` are true.

## Honest caveats

- Synthetic measurement data only. No real sensor, hardware attestation, calibration, or physical-truth
  claim is made.
- `assessedTrustLevel=SIGNED_DEVICE` is server-assessed at ingest. Payload `trustLevel=DECLARED` is only
  declared audit data and is not the displayed trust decision.
- Custody events are canonical econ-events via shipment helpers plus InMemoryHopExecutor — process dogfood,
  not escrow-settlement proof.
- Both anchor submissions initially hit the known parallel nonce race on the ops account; the outbox healed
  both by finding the already-submitted transaction onchain. This is the designed 237-5/8 behavior, but it
  remains operationally relevant.
- Public audit wording: **parallel Devin audit passed; Arc/external confirmation pending** (D-240-Q19
  residual audit debt).
