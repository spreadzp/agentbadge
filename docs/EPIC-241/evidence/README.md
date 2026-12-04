# EPIC-241 evidence — software conformance

SLICE-241-1/241-2/241-3 artifacts. Everything here is explicit **synthetic
`fixture:software:*` conformance data**. It is not production evidence, not a
production-adoption claim, and review signatures are declared-attestation
evidence only (no cryptographic verification claim in Phase 0).

The portable static corpus itself lives outside this server repository at
`packages/process-contracts/fixtures/v1/software/` (SLICE-241-2). This directory
keeps the git-visible executable evidence generator and generated report.

## Files

| file | content |
|---|---|
| `generate-software-adapter-report.mts` | deterministic local generator for adapter + portable-fixture evidence; no network, ledger, keys, or secrets |
| `software-adapter-report.json` | summary evidence report: workflow, lineage, policy-digest, artifact-content-digest, fail-branch, isolation, determinism, unresolved-actor checks, and hashes of the detail files |
| `software-adapter-green-projections.json` | full synthetic green-path inputs and commit/CI/review/release projections |
| `software-adapter-branch-projections.json` | full synthetic CI-fail and review-request-changes branch inputs/projections |
| `generate-software-conformance-report.mts` | deterministic SLICE-241-3 conformance generator; no network, chain RPC, or secret key material |
| `software-conformance-report.json` | machine-readable eight-criterion conformance report with release commitment summary, artifact, and local anchor evidence |
| `software-conformance-commitment.json` | full synthetic StateTransitionCommitment artifact produced through the EPIC-237 commitment creation path |
| `software-conformance-anchor.json` | local mock-send anchor evidence; `blockNumber: "0"` and `mode: "mock-send-no-chain"` explicitly mean no chain claim |
| `software-conformance-adversarial-review.md` | independent clean-context Devin/SWE truthfulness review verdict, findings, and dispositions; Arc Studio intentionally deferred per D-241-Q14 |
| `generate-software-negative-cases.mts` | deterministic SLICE-241-4 negative-case evidence generator; no network/chain/secrets |
| `software-negative-cases.json` | structured evidence for CI-fail, review-reject, forged-release-digest, and unknown-committer negatives with their own rejection codes |

## Reproduce

From `hackathon/server`:

```bash
bun docs/EPIC-241/evidence/generate-software-adapter-report.mts
bun docs/EPIC-241/evidence/generate-software-conformance-report.mts
bun docs/EPIC-241/evidence/generate-software-negative-cases.mts
git diff --exit-code docs/EPIC-241/evidence/software-adapter-report.json docs/EPIC-241/evidence/software-adapter-green-projections.json docs/EPIC-241/evidence/software-adapter-branch-projections.json docs/EPIC-241/evidence/software-conformance-report.json docs/EPIC-241/evidence/software-conformance-commitment.json docs/EPIC-241/evidence/software-conformance-anchor.json docs/EPIC-241/evidence/software-negative-cases.json
```

Expected report checks include: all four green-path mappings `SUPPORTED`,
CI-fail/review-reject branch projections executable but not release-gate
satisfied, transitive `spec → commit → build → release` lineage matching
adapter subject refs, release-step policy hash matching
`SHA-256("agentbadge.policy:" + RFC8785(policy))`, CI/release document content digests
matching the committed synthetic artifact bytes, unknown actor probe
`PARTIAL` with `ACTOR_UNRESOLVED`, workflow DAG issues `[]`, deterministic
rerun `true`, portable corpus isolation from supply-chain/shipment/custody/batch
semantics, and no shipment/batch/custody/supply-chain semantics in projections.

SLICE-241-3 note: the release-gate policy fixture uses contract-compatible dotted states `software.review-approved` and `software.released`; this is the integration correction needed for the StateTransitionCommitment schema, not a relaxation of the gate. The release-gate decision itself is software-domain verification; EPIC-237 code is used downstream for commitment creation, artifact hashing, and the local anchor outbox. Review signatures remain declared-attestation evidence only.
