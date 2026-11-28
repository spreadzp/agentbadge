# SLICE-260-10 Report — prod verification (deploy phase)

**Status**: DEPLOYED + smoke-verified; **live run paused on operator
secrets** (per decision). Runbook: `../S10-PROD-RUNBOOK.md`.

**Date**: 2026-11-28 · **MYPROJ-3189**

## What shipped

| Step | Result |
|---|---|
| `@agentbadge/database@0.6.62` | published to npm (DB branch = main+9 superset — safe publish) |
| Server pin | `package.json` → `0.6.62`, commit `8cb837ac` |
| Cherry-pick | 29 epic commits onto `deploy-230-prod@2b9f6f3f` in `/tmp/deploy-260-test`; all landed; `bun.lock`/`package.json` merged as prod-deps + 0.6.62 pin |
| Mirror sync | authoritative rsync of `deploy/database/` (src/prisma + migrations + package.json) from the DB epic branch — superset of prod's drifted mirror, adds ProcessDemo models + 3 main migrations prod lacked |
| `openapi.yaml` | regenerated on the merged tree (picked version had epic-only routes) |
| Suite on merged tree | **113/113** process-demo green against npm `0.6.62` |
| `fly deploy` (canonical `scripts/deploy.sh`, mirror-sync auto-skipped — committed mirror used) | image `deployment-01M8HYANW9JTZDJSC1KKMQG6EC`; release_command applied migrations; 2/2 machines healthy; DNS verified |
| Smoke | `/health` 200 · `/api/demo/{tasks,project,agents,showcase}` 200 · `verified-data`/`raw-data` 402 (x402 gate) · ETag + `max-age=0, must-revalidate` live |

## Migrations applied to prod (release_command)

`20261126T1159_ai_foundation`, `20261126T1259_review_decision_ai_run_ref`,
`20261126T1355_webhook_outbox` (main-branch migrations prod's stale mirror
was missing), `20261128T1943_process_demo_live_role_unique` (S9 M13).
All additive — verified no DROP/ALTER/TRUNCATE.

## Decisions taken

- **Publish**: DB worktree branch confirmed clean child of `main` → 0.6.62
  published directly, no rebase needed.
- **Merge conflicts**: mirror-only conflicts during picks resolved
  `--ours` (prod side) then one final authoritative rsync from the DB
  epic branch — avoids per-commit mirror whack-a-mole.
- **openapi.yaml**: took the epic's file during the pick, then
  regenerated on the merged tree (it encodes the full route set).
- **Live run paused**: prod-side secrets are operator-supplied
  (`PD_OPERATOR_KEY`, webhook secret+config, escrow keys, verifier,
  `PD_CI_ALLOWLIST`, testnet USDC budget, `demo.agentbadge.xyz` DNS).

## Provider research (runbook §3)

The `PD_*` provider contract is a thin REST shape
(`POST/GET/DELETE {endpoint}/sessions`, fields
`sessionRef`/`status`/`prNumber`/`headSha`). Neither runtime speaks it:

- **Devin** — real v1 API (`api.devin.ai/v1`) uses `{prompt}` bodies,
  `session_id`, `status_enum`; field names and lifecycle enum all differ.
  A ~150-line shim is required (spec written in the runbook). v3
  (`cog_*` service-user tokens, org-scoped) is the current API; v1 still
  works. v1 lacks a cancel endpoint → DELETE maps to v3 archive or
  best-effort.
- **Hermes** — `bun run hermes` is an interactive MCP-client REPL for
  registry ops; no session surface, doesn't consume TaskSpec→PR.
  Runbook recommends serving both roles via the Devin shim (or
  operator-manual mode) — the evidence pipeline never trusts provider
  claims anyway.

**New code needed for the live run**: `pd-provider-shim` — **implemented**
(`scripts/pd-provider-shim.mts`, ~360 lines): devin mode → real Devin v1
API (session_id/status_enum mapping, structured_output for pr/sha,
best-effort cancel), manual mode → operator task sheets + `--status` CLI.
Smoked locally end-to-end.

## Footguns for whoever deploys next

- `scripts/deploy.sh` re-syncs `deploy/database/` from
  `../../packages/database` when resolvable — on a full checkout it
  would sync **main's** contract (no ProcessDemo models until merge).
  Deploy from the committed mirror.
- Prod currently runs a detached-HEAD build (`a33363ad` in
  `/tmp/deploy-260-test`). The pick stack needs a branch home — FF-push
  to `deploy-230-prod` or new `deploy-260-prod` (operator decision).
- Post-rolling-update 500s (`Connection terminated unexpectedly`) are
  transient PG reconnects — retry before diagnosing.
- 4 pre-existing `tsc` errors (`viem` inferred-type, untouched prod
  files) — no tsc gate in the Dockerfile; non-blocking but worth a
  fix-up slice.

## AC check (S10)

- [x] Prod deploy carries all epic slices (S1–S9) ✓
- [x] Migrations applied, demo read model live ✓
- [x] Public endpoints verified (200s, ETag, x402 402s) ✓
- [~] Live showcase run — **paused on operator secrets** (checklist in
  runbook §2; provider shim is the one code gap)
- [x] Runbook + secrets checklist written ✓
