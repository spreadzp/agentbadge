# EPIC-241 evidence — software conformance

SLICE-241-1/241-2 artifacts. Everything here is explicit **synthetic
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

## Reproduce

From `hackathon/server`:

```bash
bun docs/EPIC-241/evidence/generate-software-adapter-report.mts
git diff --exit-code docs/EPIC-241/evidence/software-adapter-report.json docs/EPIC-241/evidence/software-adapter-green-projections.json docs/EPIC-241/evidence/software-adapter-branch-projections.json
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
