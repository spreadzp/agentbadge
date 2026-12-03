# EPIC-241 evidence — software conformance

SLICE-241-1 artifacts. Everything here is explicit **synthetic
`fixture:software:*` conformance data**. It is not production evidence, not a
production-adoption claim, and review signatures are declared-attestation
evidence only (no cryptographic verification claim in Phase 0).

## Files

| file | content |
|---|---|
| `generate-software-adapter-report.mts` | deterministic local generator for the adapter evidence report; no network, ledger, keys, or secrets |
| `software-adapter-report.json` | generated projections for commit/CI/review/release, workflow validation, determinism and unresolved-actor checks |

## Reproduce

From `hackathon/server`:

```bash
bun docs/EPIC-241/evidence/generate-software-adapter-report.mts
git diff --exit-code docs/EPIC-241/evidence/software-adapter-report.json
```

Expected report checks: all four mappings `SUPPORTED`, unknown actor probe
`PARTIAL` with `ACTOR_UNRESOLVED`, workflow DAG issues `[]`, deterministic rerun
`true`, and no shipment/batch/custody/supply-chain semantics in projections.
