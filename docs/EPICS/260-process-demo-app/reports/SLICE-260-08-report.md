# SLICE-260-08 Report — Arc audit (security review + fixes)

**Status**: DONE — 4 commits on `epic-260-process-demo` (server) +
`93ccb6c` on `epic-260-process-demo` (database worktree). Findings +
dispositions: `../reviews/REVIEW-FINDINGS-260.md`.

**Date**: 2026-11-28 · **MYPROJ-3188**

## Audit run

External Arc Studio was **blocked** (`arc-studio login` — stored
credentials expired 2026-11-16 → 403; login is a browser flow that
needs the user). Substitute: (a) `arc-prep` subagent prepared the
full audit prompt for the external run —
`out/arc-studio/prompts/260-audit-process-demo.txt` — and (b) an
independent in-repo `reviewer` subagent ran an adversarial pass over
the whole module (31 lib files, 14 route files, DB stores) with no
authoring context.

**Verdict**: REQUEST CHANGES — 2 Critical + 3 High + 11 Medium +
~15 nits. Per workflow: findings are claims → every C/H mechanism
was verified against code before any fix.

## Fixed

| ID | Issue | Fix |
|---|---|---|
| C1 | Unique-violation catch then in-tx SELECT → aborted-tx 25P02 → 500 on webhook redelivery + dedupe wedge (`deliveries`, `evidence`, `snapshots`) | `INSERT … ON CONFLICT DO NOTHING` via `db.raw.sql` (`param()`/`txt()`, `.returnsRow()`, `runtime().query()`) — no read inside a possibly-aborted tx. DB worktree `93ccb6c`. |
| C2 | Deterministic `jobRef` + permissionless `TaskEscrow.deposit` → foreign squatter could own a task's hold slot; resume adopted ANY hold; settle would approve a foreign claimer | `EscrowHoldView += poster/timeoutAt`, `EscrowAdapter.posterAddress()`; `fundTask` resume requires poster+claimer+amount match else INCONSISTENT; `settleOne` FOREIGN_CLAIMER belt-check; reclaim `timeoutAt` pre-check → 409. |
| H3 | Coder's own GH login satisfied the "independent reviewer" factor | Reviewer factor excludes coder-authored reviews; `createAssignment` rejects a second role sharing another role's bound `githubIdentity`. |
| H4 | `boundVia:"branch"` trusted the `pd/<exec>` marker alone — forged branch names claimed bindings | Branch-via requires `actorLogin ===` bound exec's identity; forged claims record unbound (kept for forensics). |
| M6 | fundTask bound the **oldest** exec of a role | Binds the latest; deposits on terminal execs stay recoverable via reclaim. |
| M7 | Reviewer exec detectSubmission used the coder pin path | Reviewer resolves `REVIEW_SUBMITTED` task-scoped by actor identity. |
| M8 | Pin accepted headSha bound to a foreign exec | `409 SUBMISSION_FOREIGN_PR`. |
| M9 | Rebind after funding diverged ledger wallet from on-chain claimer | `409 RECIPIENT_SEALED` once an obligation exists. |
| M11 | Operator `stateReason` leaked into public timeline | Sanitized at the projection boundary. |
| M14/M15 | Missing list-limit cap; verifier fetch without timeout | `limit` schema; `AbortSignal.timeout(15_000)`. |
| nits | overrun without estimate, NaN repoId → 500, raced status flip, dead `atMs`, freeform currency | 400/409/409, schema dropped, `z.literal("USDC")`. |

## Accepted residual (S9 candidates, documented)

- **H5** — `commit_sha` binding: content-addressed by design; real
  hardening = CI-app/sender allowlist on status/check_run delivery.
- **M12** — emit-inside-atomic phantom events: single-operator +
  ledger dedupe keys; real fix = outbox/after-commit emit.
- **M13** — verdict/assignment race: needs partial-unique index the
  migration tooling can't express.

## Test regressions caught by the new validations

The new gates initially failed 10 existing tests — all triaged:

- `TASK_TERMINAL` fund check (first cut) blocked the canonical
  accept→fund→settle flow — removed; the exec-selection fix (latest
  exec) is the honest M6 semantics, payability stays with the settle
  condition gate.
- `FakeEscrowAdapter.timeoutAt` used real `Date.now` while tests run
  a fixed `NOW` — the fake now takes an injectable epoch-seconds clock
  (parity with the contract's `block.timestamp`).
- 02-submissions "second pin" spec asserted the pre-M8 semantics —
  updated to `409 SUBMISSION_FOREIGN_PR`.
- 02-webhook forged-actor spec asserted the pre-H4 semantics —
  updated to unbound+forensic.

## New regression coverage

`tests/process-demo/process-demo-08-audit.test.ts` — 8 adversarial
specs: squat-hold reject (poster/claimer/amount each), FOREIGN_CLAIMER
settle belt, H3 identity conflict + self-review factor, H4 forged
branch, M6 latest-exec + dead-exec CONDITION_NOT_MET, M8 foreign pin,
M9 sealed rebind, M11 sanitized timeline.

## Gate

tsc ✓ · eslint ✓ (0 errors) · vitest **106/106** process-demo
(10 files) · `check:openapi` ✓ · DB worktree committed `93ccb6c`
(deploy mirror code-only fix — `src/prisma/` unchanged, nothing to
sync).

## Open

- External Arc Studio run still needs `arc-studio login` (user
  action) — prepared prompt ready; its findings supersede/extend
  `REVIEW-FINDINGS-260.md`.
- Working tree carries an uncommitted `.github/` impeccable-skill
  bundle sync (from the mid-slice skill update — not S8 scope).
