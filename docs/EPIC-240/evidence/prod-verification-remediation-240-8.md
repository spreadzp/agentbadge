# SLICE-240-8 production verification remediation evidence

Date: 2026-12-03  
Production runtime during targeted re-verification: `gitCommit=066c6914`, version `0.17.0`, database up.

This file summarizes the externally visible remediation evidence. The full cloud
Devin reports are preserved beside it:

- `cloud-devin-prod-verify-report-2026-12-03.notify` — initial independent verification.
- `cloud-devin-prod-reverify-report-2026-12-03.notify` — targeted re-verification after remediation.

No private key material, transport signature values, or capability-file contents are copied here.

## Finding outcomes

| finding | outcome | evidence |
|---|---|---|
| H1 fresh positive measurement ingest not externally testable | **resolved without weakening secrets** | one-shot exact-body/time-boxed capability was generated locally without the device private key; cloud verifier independently validated the capability binding, performed one exact-body POST, received 201, then reverified the immutable public artifact. Sequence 6 artifact digest `0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629`; signer recovered to `0x4FA799165bc11E0571829C6fDfc290d9c7425f45`; previousRecordHash matches seq5 `0xad60b8aa30f9dcb294d057c6fb85932b535de5ef797c9b0bb29ec019853049b1`. See `measurement-ingest-prodseed-seq-6.json` and `measurement-artifact-verification.json`. | <!-- secret-scan:allow -->
| H2 document bytes CSP overwritten | **fixed + prod reverified** | server commit `066c6914`; text/html probe artifact bytes now return exact `content-security-policy: sandbox` plus `x-content-type-options: nosniff`. |
| L1 OpenAPI document examples keyed by contentDigest | **fixed + prod reverified** | regenerated OpenAPI examples now key `artifactUri` by artifactDigest `0x2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824`. | <!-- secret-scan:allow -->
| L2 expired document check | **confirmed spec drift / not applicable** | DocumentArtifact has no expiry/validity fields in the current contract; no silent code change was made. |
| L3 `/health` Arc cursor/head inconsistency | **deferred Low observability/indexer configuration debt** | not part of measurement surface; tracked separately as MYPROJ-3360. Evidence: production `FORENSICS_ENABLED` is false, so cursor data is stale; secret digests indicate `ARC_RPC_URL` and `ARC_MAINNET_RPC_URL` currently point at the same endpoint, explaining the wrong head source. |

## Independent re-verification result

Cloud verifier report: **5/5 PASS, findings none new**.

1. `/health` baseline PASS on `066c6914`.
2. H2 CSP probe PASS: exact sandbox header present.
3. L1 OpenAPI example PASS.
4. H1 positive ingest PASS: one exact-body POST -> 201, sequence 6, immutable artifact digest/signature/chain verified independently.
5. LOCAL-NOTIFY delivery PASS.

Important interpretation note from the verifier: shipment replay measurements are custody-evidence
projections. The fresh seq6 measurement is not expected to appear in replay unless it is referenced
as temperature custody evidence; it is proven by the 201 ingest response plus immutable public artifact
verification.

## Remaining caveats

- All measurement data remains synthetic `DEVIN-TEST`; no real-sensor, hardware, calibration, or physical-truth claim.
- The capability package was exact-body and time-boxed; it did not disclose or weaken the registered device key.
- Public audit wording remains: **parallel Devin audit passed; Arc/external confirmation pending**.
