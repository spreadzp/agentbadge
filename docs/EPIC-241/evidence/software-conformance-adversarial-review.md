# SLICE-241-3 adversarial truthfulness review

Date: 2026-12-03
Reviewer: independent clean-context Devin/SWE adversarial reviewer (`audit-adversarial-swe`)
Scope: `src/server/lib/process/software/conformance*.ts`, software adapter/fixture harness, generated conformance report/commitment/anchor evidence, and referenced EPIC-237 commitment/anchor code.
Arc Studio: intentionally not used for this slice; this follows D-241-Q14 because the run is network-free/mock-send and adds no new crypto or onchain primitive.

## Verdict

**APPROVE WITH NITS**. No Critical or High findings. The reviewer verified that the report does not fabricate green criteria: fail branches execute, digest comparisons are strict, the mock anchor is explicitly labeled, no private key material leaks, and the software-domain verification boundary is disclosed.

## Medium findings and disposition

1. **M-1 — domain verification replaces central `verifyCandidate`.** Accepted deviation, not hidden. The central EPIC-237 verifier is econ-events-shaped, while SLICE-241 requires software-native inputs without econ-events coupling. The software release gate performs domain policy/evidence/lineage/candidate checks; EPIC-237 machinery is still used downstream for `createCommitment`, artifact hashing, signer binding, and the local anchor outbox. This boundary is recorded in report criterion `release-commitment-reproducible` and in D-241-Q14 implementation facts.
2. **M-2 — forbidden-term scan coverage was incomplete.** Remediated before acceptance: scan now covers manifest, actors, workflow, policy, policyRef, all six inputs, lineage, documents, and all six projections; additional evasion spellings (`supplychain`, `econ-events`) are included. Report evidence exposes `scanCoverage`.

## Low/nit disposition

- **N-1 raw-byte hashing:** remediated. Fixture artifact content is read and hashed as bytes (`Uint8Array`), not utf8 text round-trips.
- **N-2 mock chain-shaped fields:** accepted with explicit labels. `blockNumber: "0"`, `mode: "mock-send-no-chain"`, and README text state there is no chain claim.
- **N-3 declared-only review attestation:** accepted Phase 0 boundary; no cryptographic reviewer identity proof is claimed.
- **N-4 intra-process reproducibility:** accepted for local conformance. Generator-level byte stability is also checked by regenerating evidence and comparing file hashes.
- **N-5 exactly-one release policyRef assumption:** remediated. The criterion now requires at least one valid release PolicyRef and a match to the fixture policy hash rather than hard-coding length one.

## Positive verification points

- CI-fail and review-request-changes branches execute through the same gate and never mint an ACCEPTED commitment.
- Tampered evidence bytes produce overall FAIL and no commitment in focused tests.
- Policy hash is recomputed with the domain-separated portable digest and matches `policy-ref.release-gate.json`.
- The anchor path exercises the real EPIC-237 outbox/attempt engine; only network send is mocked.
- No supply-chain/econ-events runtime coupling and no private key material were found in evidence.
