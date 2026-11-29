# SLICE-260-09 Report — audit-fixes (residual closure)

**Status**: DONE (pending external Arc Studio verify — still blocked
on `arc-studio login`). Server commits `fa3c6bd0` + `5658bfe1` on
`epic-260-process-demo`; database commit on the DB worktree
(`contract.prisma` + `20261128T1943_process_demo_live_role_unique` +
in-mem store parity). Findings doc updated: `../reviews/REVIEW-FINDINGS-260.md`.

**Date**: 2026-11-28 · **MYPROJ-3189**

## Scope

S8 closed all Critical/High + 10 mediums and documented three
accepted-residual findings for S9. This slice closes all three —
**no accepted-residual findings remain** — plus the AC-required
VERIFY pass.

## Fixed (S9 residuals)

| ID | Was | Fix |
|---|---|---|
| H5 | `commit_sha` binding is content-addressed, but ANY GitHub app could emit a signed green `check_run`/`status` delivery and satisfy the CI factor | `ciAllowlist` on `ProcessDemoDeps` (prod: `PD_CI_ALLOWLIST` comma-separated logins). `resolveCiFactor` and the `CI_STALLED` sweep ignore CI rows from non-allowlisted senders; **unset ⇒ nothing is trusted (fail-closed)** — a forged CI row can never green-light a snapshot, and a forged `CI_STARTED` can't park an exec in `CI_STALLED`. Rows still record+bind — evidence is a faithful log of what GitHub delivered; trust is a consumption decision. |
| M12 | `emitOf` inside `stores.atomic` → rolled-back tx leaves phantom ledger rows | `work_offer` (createAssignment) and `deliver` (pinSubmission) emits hoisted outside their atomic — they fire only after the tx commits. The other emit sites were already post-commit (`transitionExecution`, `settleTask`). |
| M13 | Two live execs / two ACTIVE assignments per (taskId, role) possible under a raced createAssignment pair | Contract now expresses both seats as partial-unique `@@index([taskId, role], unique: true, where: …)` — migration `20261128T1943_process_demo_live_role_unique` (applied to `agentbadge_epic260`; indexes verified live: `processDemoExecution_one_live_role_27e55f8c`, `processDemoAssignment_one_active_role_df1bfa6b`). In-mem stores mirror the same rejects; PG `catchUnique` maps violations → `null` → service throws conflict. HOLD states stay live (a parked exec occupies the seat); terminal frees it. |

## The M13 blocker, resolved

The first approach — a hand-authored same-hash `rawSql` migration —
hit `MIGRATION.CONTRACT_SPACE_VIOLATION` (`sameSourceAndTarget`):
self-edges require a `data`-class op, which DDL doesn't carry.
The right path was simpler: the contract language supports
`@@index(..., unique:, where:)` directly, so the seats are a normal
contract diff → `migration plan` → `db migrate` — no self-edge, no
opaque ops, drift detection keeps working.

## VERIFY pass

External Arc Studio remains blocked (`arc-studio run` → Cloudflare
403; `arc-studio login` is a browser flow — **user action needed**).
Interim substitute (same pattern as S8): an independent `reviewer`
subagent re-verified every FIXED claim in REVIEW-FINDINGS-260.md
against the code, including the new S9 fixes.

**Verdict: APPROVE WITH NITS** — all C/H + medium fixes verified real
and mechanism-correct; M13's index predicate matches the code-level
liveness definition exactly (HOLD stays live). One actionable nit
found and fixed on the spot: `github.ts` raced-flip "409" +
repo-not-found "404" + `orchestrate.ts` exec-not-found "404" were
plain `Error` objects that `ctx.fail` collapsed to 500 — now
`errorResponse` typed statuses (commit `dbbec564`, +2 specs).
Doc-vs-code corrections folded into the findings doc
(`ROLE_CONFLICT`, `RECIPIENT_SEALED`). Documented-accepted nits:
reviewer-factor oldest-exec `find` (unreachable), `SUPERSEDED`/
`CANCELLED` vocabulary-only statuses (deliberate — role seat never
re-staffs), hardcoded terminal-state list in the index predicate
(future states need a new migration).

## Gate

- `tsc --noEmit` clean (server + database-epic-260)
- `eslint` clean (0 errors)
- `vitest` **113/113** process-demo (106 → +5 S9 specs, +2 verify-nit specs)
- `check:openapi` clean
- Deploy mirror `deploy/database/` synced (contract + migration)

## Regression coverage added (`process-demo-08-audit.test.ts`)

- **H5**: forged-sender green `check_run` → `HOLD` +
  `CI_MISSING_ON_PINNED_SHA` (row stays bound as audit trail);
  allowlisted sender → `ACCEPTED` control.
- **M12**: spy asserts `ledger.append` never observes `inAtomic`.
- **M13**: store-level — second live exec / second ACTIVE assignment
  rejected; terminal frees the seat; HOLD stays live.

## Production surface

New env: `PD_CI_ALLOWLIST=github-actions[bot],<ci-app>` — REQUIRED
for CI evidence to count in prod (fail-closed when unset). Add to the
S10 prod-verification env checklist.

## Left for later

- **External Arc Studio verify** — pending `arc-studio login`
  (blocks the AC checkbox "VERIFIED аудитором" in the strict sense;
  interim verify-pass stands in, as in S8).
- `.github/` impeccable skill-bundle sync — still uncommitted in the
  worktree (not epic scope).
