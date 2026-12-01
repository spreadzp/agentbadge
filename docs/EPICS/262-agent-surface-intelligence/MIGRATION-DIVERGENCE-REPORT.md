# Migration Divergence Report — deploy/database (2026-12-01)

## Verdict

**RESOLVED — no retrofit needed.** The divergence was a transient graph state
produced by parallel-worktree mirror syncs, not a corruption of prod migration
state. Once the mirror lineages were properly merged and a deploy from clean
main HEAD shipped, marker/graph/refs converged. Proof captured 2026-12-01
21:48 UTC on the running production machine.

## Diagnosis (read-only evidence)

`deploy/database` is a hand-synced **mirror** of `packages/database`
(commit series "chore(deploy): sync deploy/database mirror …"). The mirror
history around the incident window:

```
2aaf2e99  sync — post-282 squash @ 473fb28a
4a39ac23  sync — x402_receipt_pull @ 1c32c410
93076409  re-sync post db-merge — x402_receipt_pull ops RESTORED (0.6.77)
9009d6cd  sync — asset lineage @ ece37bc   ← linearized chain, ref db → e1a960a3
```

Root cause chain:

1. Nov 29 – Dec 1 several parallel agent sessions authored migrations in
   divergent worktrees and mirror-synced them independently.
2. A bad merge of those lineages **lost x402_receipt_pull operations**
   (hence the explicit "ops restored" re-sync 93076409) — direct evidence
   the on-disk graph transiently carried **two branch tips**.
3. `db migrate --advance-ref db` resolving its target across two tips
   fails with `MIGRATION.AMBIGUOUS_TARGET` — this is what blocked
   release_command on the 2026-12-01 evening self-serve deploys
   (worktree images carried the pre-merge graph).
4. The asset_lineage mirror sync (9009d6cd) plus the origin/main merges
   linearized the chain; prod's marker had never left the chain — the
   database itself was never corrupt, so no retrofit/baseline surgery
   was required.

## Proof of resolution (2026-12-01 21:46–21:48 UTC, prod machine)

`migration ref list`:
```
db → e1a960a31620d646d53839acb6a31efbfaf571268f5510d5799c63a14273fccc
     (= toContract of tip migration 20261201T1719_asset_lineage)
```

`db migrate --show --db $DATABASE_URL` → `"Already up to date — nothing to run"`, ok:true

release_command equivalent (`db migrate --advance-ref db`, prisma 8.0.0-rc.15):
```
exitCode: 0, migrationsApplied: 0, summary: "Already up to date"
markerHash: e1a960a3…  pathDecision.alternativeCount: 0  ← no ambiguity
advancedRef: db → e1a960a3…
```

Running image: `deployment-01M8SQ417JEVF0GR90HQSPWE2Z` (release v564,
complete, deployed from clean main HEAD after the linearization — its
release_command ran with the fixed graph; failed releases surface as
failed, cf. v559/v561 same evening).

## Acceptance gates status

| Gate | Status |
|---|---|
| a. release_command exits 0 in real deploy | ✅ proven at runtime level (exact command, exit 0, prod DB) and by v564 completing from clean main |
| b. deploy-provenance rule | ⚠️ process rule, not code — restated here: deploy only from clean main HEAD (`git status` empty). The 2026-12-01 incidents (this divergence + the c74 blog overwrite) both trace to worktree deploys |
| c. build-context regression | ✅ fixed in 9dbf16b9 (`**/node_modules` in .dockerignore); verify "transferring context" ≈100-200MB on next deploy |
| d. debts section updated | ✅ this report + SELFSERVE-ONBOARDING.md marked RESOLVED |

## Notes for future sessions

- `fly ssh console` machines have no `node` — run prisma via
  `bun node_modules/prisma/dist/prisma.js` inside `/app/deploy/database`
  (exact pinned rc.15, no bunx network resolution).
- fly wireguard decays under parallel session load: `fly agent restart`.
- Never edit an already-applied migration file; never mirror-sync from a
  worktree that isn't merged to main first — mirror syncs must themselves
  follow the provenance rule.
