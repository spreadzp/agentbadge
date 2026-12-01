# TASK: Fix Prisma 8 migration divergence in deploy/database (EPIC-262 operational debt)

## Context — how we got here (verified facts, not guesses)

`deploy/database` uses **Prisma 8 (RC)** — contract.prisma + migration graph
with hash-chained migrations and refs, NOT classic prisma migrate. Release
command in fly.toml:

```
release_command = "sh -c 'cd /app/deploy/database && bunx prisma@8.0.0-rc.15 db migrate --advance-ref db'"
```

Documented debt in `docs/EPICS/262-agent-surface-intelligence/SELFSERVE-ONBOARDING.md`
(Operational debts section): "prisma migration divergence in deploy/database
blocks release_command — deployed with release_command temporarily disabled".

Root cause hypothesis (high confidence, verify): during Nov 29 – Dec 1 several
**parallel agent sessions deployed from divergent git worktrees** instead of
main HEAD. Concrete evidence from 2026-12-01: a 239-asset-lineage session
deployed a worktree image at 21:02 that overwrote a same-evening deploy of
main; the migration `20261201T1719_asset_lineage` reached prod through that
lineage. If any migration file was rebased/cherry-picked/rewritten between
worktree and main, or applied in an order the main graph doesn't reproduce,
prod's migration marker hash is unreachable from the on-disk graph —
`MIGRATION.HASH_NOT_IN_GRAPH` / `HASH_MISMATCH` / silent no-op class of
divergence. On 2026-12-01 ~22:40 a deploy from clean main HEAD *did* complete
its release_command — so the divergence may be partial (marker ahead of graph,
extra refs, or pending-migration mismatch) rather than a hard failure. The
first job is to find out exactly which it is.

## Environment

- fly app: `agent-passport-hedera` (region ams), postgres app: `agentbadge-pg-vm`
- prod DB reachable via `DATABASE_URL`/`DIRECT_URL` secrets (fly ssh console
  or `fly proxy` tunnel; wireguard occasionally decays — `fly agent restart`)
- migration tree: `deploy/database/migrations/app/` (latest:
  `20261201T1719_asset_lineage`), plus `migrations/snapshots/` (~61MB bootstrap
  snapshots — do not delete, they serve fresh-environment bootstrap)
- **prod DB contains live financial evidence** — escrow execution journal
  rows for real USDC settlements (EPIC-245 dogfood). Any destructive action
  on migration state is FORBIDDEN without explicit owner approval.

## Required reading BEFORE touching anything

The project carries a prisma-8 skill — read it and follow it as a checklist:

- `packages/database/.claude/skills/prisma-8/SKILL.md`
- especially `references/migration-model.md` (refs, `--advance-ref`,
  retrofit workflow for deployed databases) and `references/migrations.md`
  (`MIGRATION.HASH_MISMATCH`, drift, `db sign`, `db verify`)

## Work plan

### 1. Diagnose — read-only only

- `bunx prisma@8.0.0-rc.15 migration ref list` against prod (via tunnel)
- `migration show` / graph inspection: which hashes are on disk, which hash
  is the prod marker, is the marker reachable in the graph
- `db verify` for schema drift between contract and prod
- Reproduce locally what release_command does, capture the exact error
  envelope (code/why/fix/nextActions) if it fails
- Check `migrations/app/refs` contents vs prod refs
- Produce a written diagnosis: exact divergence type, which migration(s)
  involved, which deploy/commit introduced it (git log on migration files
  vs fly image history `fly releases`/`fly machines list`)

### 2. Fix — per prisma-8 retrofit workflow, least invasive option first

Preferred order:
1. If marker is ahead of graph but schema matches contract: make the graph
   reach the marker — baseline/retrofit path from migration-model.md
   ("deployed database you must not touch": build baseline offline at the
   deployed contract state). No prod writes beyond ref/marker bookkeeping.
2. If a migration file was rewritten after being applied: restore the exact
   applied content as a historical node, add the corrected version as a new
   migration. NEVER edit an already-applied migration file in place.
3. If refs are inconsistent (extra/stale refs): `migration ref set/delete`
   cleanup, documented one by one.

Forbidden without explicit owner approval in the session chat:
- dropping/resetting any prod table including migration bookkeeping tables
- `db sign` on prod without showing the exact diff it would bless
- editing already-applied migration files
- disabling release_command in fly.toml as a "solution" (that is the debt,
  not the fix)

### 3. Deploy-hygiene acceptance gates (the point of doing this inside 262)

The next 262 deploy must prove all of these green:

a. **release_command runs and exits 0 in a real fly deploy** — no
   `--skip-release-command`, no disabled release_command.
b. **Deploy provenance rule**: deploy only from a clean checkout of main
   HEAD (`git status` empty, no uncommitted files). Parallel sessions must
   never deploy divergent worktrees — this is the root cause of both the
   migration divergence and the 2026-12-01 incident where a worktree deploy
   overwrote a published blog article (c74 404 for ~1.5h). If your work
   isn't merged to main yet, merge first, deploy second.
c. **Build context regression check**: `.dockerignore` now has
   `**/node_modules` (fixed in commit ea195960 — nested
   `deploy/database/node_modules` was 1.1GB of the 1.2GB context). Verify
   the "transferring context" stage of your deploy is in the ~100-200MB
   range, not ~880MB. If it regressed, stop and fix the ignore rules first.
d. After deploy: re-run the diagnosis commands from step 1 and confirm
   marker/graph/refs consistent; update the Operational debts section of
   SELFSERVE-ONBOARDING.md — mark this debt RESOLVED with date, commit,
   and the diagnosis summary.

### 4. Report

Written report in the epic folder (`MIGRATION-DIVERGENCE-REPORT.md`):
diagnosis, root cause chain (which deploy/worktree/commit introduced it),
exact fix applied, proof of green release_command (deploy log excerpt),
before/after `migration ref list` output.

## Notes

- release_command hangs are usually NOT migration logic: cold
  `bunx prisma@rc` engine download on the 1GB release machine, degraded
  `agentbadge-pg-vm` health, or flycast transients. Verified topology (from
  `.env.deployer`, authoritative): prod PG IS the unmanaged fly postgres
  `agentbadge-pg-vm` — DIRECT_URL targets `agentbadge-pg-vm.internal:5433`,
  so its health directly affects release_command. On 2026-12-01 two hangs
  coincided with a real pg-vm degraded episode (2/3 checks); a third deploy
  passed once checks recovered to 3/3. Check `fly checks list -a
  agentbadge-pg-vm` first, retry once — do not confuse infrastructure
  transients with graph divergence.
- bunx prisma version pin `@8.0.0-rc.15` must match everywhere (fly.toml,
  local repro, CI) — version skew is itself a divergence risk.
