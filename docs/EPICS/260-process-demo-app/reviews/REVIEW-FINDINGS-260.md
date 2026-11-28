# REVIEW-FINDINGS-260 — arc-audit gate (SLICE-260-08)

**Scope**: whole process-demo module — `src/server/lib/process-demo/**/*.ts`
(31 files: identity/binding, GH evidence pipeline, orchestration,
acceptance, settlement, economics, metering, read model),
`src/server/routes/process-demo/**/*.ts` (14 files incl. anonymous
`/api/demo/*`), `packages/database-epic-260` ProcessDemo* stores +
`contract.prisma`, `src/server/middleware/cors.ts`.
Not provided, so unverified: global `onError`, `error-response` helper,
operator-auth middleware internals, upstream ledger/emit machinery
(pre-existing platform code, audited under earlier epics).

**Auditor**: independent in-repo adversarial review (subagent with no
authoring context) — substitutes the Arc Studio external run, which is
currently blocked on `arc-studio login` (stored credentials expired
2026-11-16 → 403). The prepared audit prompt
(`out/arc-studio/prompts/260-audit-process-demo.txt`) is ready for the
external pass; this document records the interim audit result. When the
external run completes, its findings supersede/extend this file.

**Severity policy** (per arc-audit workflow): Critical/High = must fix
before Done; Medium = fix or document as accepted; Nits = optional.
Gate fails while C/H findings are open.

---

## Findings

Disposition legend: **FIXED** = code change landed + regression spec ·
**ACCEPTED** = residual risk, documented for S9 hardening ·
**REJECTED** = claim did not hold under code verification.

### Critical

| ID | Claim | Verdict | Fix / evidence |
|---|---|---|---|
| C1 | `deliveries.insertOnce`, `evidence.insertOnce`, `snapshots.create` catch unique-violation then run a follow-up SELECT **inside `stores.atomic`** — Postgres tx is aborted by the unique error → 25P02 on the SELECT → 500 on webhook redelivery; dedupe wedge | **FIXED** | All three insert paths rewritten to `db.raw.sql` `INSERT … ON CONFLICT DO NOTHING` (`param()`/`txt()` helpers, `.returnsRow()`, `runtime().query()` — precedent `knowledge-taxonomy-repository.ts`). DB worktree commit `93ccb6c`. The outer-atomic unique-retry no longer reads inside an aborted tx. |
| C2 | `jobRef = keccak256("pd260:<taskId>:<role>")` deterministic + `TaskEscrow.deposit` permissionless → an attacker squats the hold slot with a foreign claimer/poster; `fundTask` resume adopted ANY pre-existing hold; `approveRelease`/`release` would pay the squatter (or revert `OnlyPoster`) | **FIXED** | `EscrowHoldView += poster/timeoutAt`; `EscrowAdapter.posterAddress()`; `ViemEscrowAdapter` takes the account address and surfaces poster/timeoutAt from `holds()`. `fundTask` resume runs `assertOwnHold` (poster+claimer+amount all match ⇒ adopt; mismatch ⇒ INCONSISTENT + typed error, never adoption). `settleOne` re-checks claimer before approve (`skipped: FOREIGN_CLAIMER`). `reclaimObligation` adds a `timeoutAt` pre-check (`RECLAIM_NOT_TIMED_OUT` 409). Regressions: `process-demo-08-audit.test.ts` C2 squat/claimer/poster specs. |

### High

| ID | Claim | Verdict | Fix / evidence |
|---|---|---|---|
| H3 | Reviewer factor counts a review authored by the **same GH identity** as the coder — self-review satisfies the "independent reviewer" factor | **FIXED** | `acceptance-factors` reviewerVerdict excludes reviews whose `githubIdentity` equals the coder exec's bound identity; `createAssignment` rejects a second role whose `githubIdentity` matches the other role's bound identity (`409 ROLE_CONFLICT`). Regressions: identity-conflict spec + reviewer-factor exclusion spec. |
| H4 | `resolveBinding` bound `boundVia:"branch"` on the `pd/<exec>` marker alone — any GH actor can push a forged branch name and claim an exec's binding (cross-exec evidence injection) | **FIXED** | Branch-via binding now requires actor provenance (`actorLogin === bound exec's githubIdentity`); forged-marker rows record unbound (`actorMatch` stays null) but land for forensics. Reviews/CI never branch-bind. Regression: forged-branch spec in `process-demo-02-webhook.test.ts` + `08-audit` review-on-forged-branch spec. |
| H5 | `commit_sha` binding trusts the pushed SHA — content-addressed by design; a pushed SHA can't be forged, but a CI app could attest a foreign commit | **FIXED (S9)** | `ciAllowlist` (PD_CI_ALLOWLIST, comma-separated logins) gates which senders count as CI evidence — `resolveCiFactor` and the CI_STALLED sweep ignore non-allowlisted CI rows; unset ⇒ nothing trusted (fail-closed). Forged rows still record+bind as audit trail. Regression: `08-audit` H5 specs (forged → CI_MISSING HOLD; allowlisted → ACCEPTED). |

### Medium (fixed)

| ID | Claim | Fix |
|---|---|---|
| M6 | `fundTask` bound the **oldest** exec of a role (`listByTask` ASC `find`) → reassignment left money on a dead exec's wallet | Obligation binds the **latest** exec of the role. Terminal execs stay fundable (deposits are slots; the settle condition gate `exec.state === ACCEPTED` decides payability; reclaim recovers). Regression: `08-audit` M6 spec. |
| M7 | Reviewer exec `detectSubmission` used the coder's PR-pin path — a reviewer can't "submit" | Reviewer execs resolve submissions via `REVIEW_SUBMITTED` evidence instead. |
| M8 | `pin` accepted a headSha whose latest PR evidence was bound to a **different** exec → cross-exec artifact claim | Pin rejects with `409 SUBMISSION_FOREIGN_PR` when the latest row is foreign-bound. Regression: `02-submissions` + `08-audit` M8 specs. |
| M9 | `rebindPayoutRecipient` re-pointed the payout wallet **after** an escrow obligation existed — obligation's snapshot wallet silently diverged from the exec | Rebind refuses once an obligation exists for the role (`409 RECIPIENT_SEALED`). |
| M11 | `stateReason` (operator prose) leaked verbatim into the public timeline | Sanitized at the projection boundary — public timeline renders typed event metadata, never operator free-text. Regression: `08-audit` M11 spec. |
| M14 | `/api/demo/tasks` list had no limit cap | `limit` schema added (default + max). |
| M15 | `HttpVerifierAdapter.verify` fetch had no timeout — a hanging verifier wedged the verdict | `AbortSignal.timeout(15_000)`, parity with provider adapters. |
| — | `recordOverrun` accepted any `used` figure — an overrun smaller than the budget was a reportable phantom | `400` when `used ≤ budget` — overruns need a real estimate baseline. |
| — | `github.ts`: NaN `repoId` → 500 path; raced status flip → silent 500 | NaN → `400`; raced status flip → `409`. |
| — | `executions` route declared `atMs` in the schema but never forwarded it | Schema dropped to match the route. |
| — | `fundTaskInputSchema.currency` freeform string | `z.literal("USDC")` — escrow is USDC-denominated. |

### Medium / nit (accepted — S9 candidates)

| ID | Claim | Disposition |
|---|---|---|
| M12 | Emits inside `stores.atomic` → a rolled-back tx can leave phantom events | **FIXED (S9)** — `work_offer` (createAssignment) and `deliver` (pinSubmission) emits fire after the atomic commits. Regression: `08-audit` M12 spec asserts `ledger.append` never observes `inAtomic`. |
| M13 | Verdict + assignment race: two live execs for a role possible under concurrency | **FIXED (S9)** — the contract expresses both seats as partial-unique `@@index … where:` (migration `20261128T1943_process_demo_live_role_unique`); in-mem stores mirror the rejects. Terminal frees the seat; HOLD stays live. Regression: `08-audit` M13 specs. |
| nits | assorted (prose hygiene, redundant fields, ordering nits) | Triaged; a handful landed with the medium batch, rest deferred to S9 polish. |

### Rejected

| ID | Claim | Why it doesn't hold |
|---|---|---|
| — | (no verified rejections — every C/H claim was confirmed against code) | — |

**Suite after fixes:** `vitest tests/process-demo` 106/106 · tsc ✓ · eslint ✓
(0 errors) · `check:openapi` ✓.

---

## P0-gate checklist (G1–G41)

Legend: ✅ verified in code/tests (slice evidence) · ⏳ provable only by
the live prod run (S10) · ❌ gap found by this audit.

### Identity / execution (r3)

| Gate | Requirement | Status | Evidence |
|---|---|---|---|
| G1 | Two distinct external agents actually did work | ⏳ live-run | Provider seam ready (PD_HERMES/DEVIN_ENDPOINT); proof = S10 prod run |
| G2 | Each has AgentBadge identity | ✅ impl | S1 identity/binding store + onboard script |
| G3 | Execution bound to specific task | ✅ impl | `ProcessDemoExecution` binding + audited rebind |
| G4 | Real PR and commit visible in GitHub | ⏳ live-run | S2 evidence pipeline binds PR+SHA; proof = S10 |
| G5 | Reviewer left a real review | ⏳ live-run | reviewerVerdict factor reads bound REVIEW_SUBMITTED |
| G6 | CI ran on the specific commit SHA | ⏳ live-run | ciVerdict factor pins `CI_COMPLETED` to headSha |
| G7 | Independent verifier signed verdict | ✅ impl / ⏳ live | VerifierAdapter + EIP-712 VerdictSigner; real endpoint env-gated |
| G8 | Each paid participant has own escrow job | ✅ impl | per-role obligations, deterministic jobRef |
| G9 | Real testnet settlements w/ receipts | ⏳ live-run | receipt store + viem adapter coded; proof = S10 |
| G10 | Public replay restores history | ✅ impl | timeline = projection over append-only facts |
| G11 | Read model shows the whole process | ✅ impl | S6 projection + S7 UI verified vs fixture |
| G12 | Public interface has no write | ✅ impl | `/api/demo/*` GET-only, no operator surface |
| G13 | No secret/credential leak | ✅ impl + audit | whitelist = zod schema boundary; audit confirms |
| G14 | Re-run never double-pays | ✅ impl | keyed replay, jobRef dedupe, CAS patches |

### Rework / evidence (r4)

| Gate | Requirement | Status | Evidence |
|---|---|---|---|
| G15 | Rework creates new iteration, never overwrites | ✅ impl | `reworkExecution` iteration+1, insert-only snapshots |
| G16 | Every submission bound to immutable SHA | ✅ impl | SubmissionSnapshot pins headSha/baseSha |
| G17 | New SHA re-reviewed + re-CI'd | ✅ impl | verdict factors pin evidence to pinned headSha |
| G18 | Multiple reworks → no repeat coder payout | ✅ impl | same execution, obligation per (task,role) |
| G19 | Reviewer paid for one completed assignment | ✅ impl | substantive review closes exec (D-260-12) |
| G20 | Estimate frozen before execution | ✅ impl | `409 ESTIMATE_REQUIRED` launch gate |
| G21 | Escrowed and settled never conflated | ✅ impl | separate economics fields |
| G22 | Actual = confirmed receipts only | ✅ impl | `actualPaid` counts CONFIRMED legs |
| G23 | Project aggregate == sum of tasks | ✅ impl | admin reconcile diffs two paths |
| G24 | Per-agent aggregate == payout records | ✅ impl | agents view derives from obligations |
| G25 | Budget limit → HOLD, not endless rework | ✅ impl | `REVIEW→HOLD_FOR_OPERATOR` parking |
| G26 | Estimate revision keeps prior version | ✅ impl | insert-only versioned estimates |

### Trust / security (r5)

| Gate | Requirement | Status | Evidence |
|---|---|---|---|
| G27 | Coder/reviewer/verifier verifiably separate | ✅ impl + audit | role-scoped execs, actorLogin match — audit probes cross-role |
| G28 | PR after submission → new revision | ✅ impl | pin per iteration; stale-SHA evidence can't satisfy factor |
| G29 | Partial payout → honest PARTIALLY_SETTLED | ✅ impl | matrix status + task rollup |
| G30 | Webhook redelivery → no dupes | ✅ impl | delivery dedupe + per-event idempotency |
| G31 | Stalled/failed exec → never false PAID | ✅ impl | timeout terminals; obligations gate on condition |
| G32 | Public API: no private data/secrets/keys | ✅ impl + audit | whitelist boundary; audit re-verified |

### Metering (r6)

| Gate | Requirement | Status | Evidence |
|---|---|---|---|
| G33 | Immutable token estimate per slice | ✅ impl | SliceEstimate insert-only versioned |
| G34 | Agent can estimate before acceptance | ✅ impl(partial) | estimate API is operator-side in v1; agent-visible estimate ships with provider flow — noted |
| G35 | Execution records actual usage per op | ✅ impl | ExecutionUsage rows per (exec,operationId) |
| G36 | Usage source marked agent/provider/verified | ✅ impl | `usage.source` field, never silently verified |
| G37 | Estimate vs actual split by input/output | ✅ impl | categories not collapsed; cached/reasoning off-basis |
| G38 | Overrun → no automatic payout | ✅ impl | budget signals are report-only; payout = condition |
| G39 | Extra budget needs explicit approval | ✅ impl | estimate revision / SliceEstimate v2 |
| G40 | Token usage never mixed with USDC | ✅ impl | two economies rendered separately (UI footnote) |
| G41 | Usage data kept for calibration | ✅ impl | append-only usage store |

**Live-run gates (r5 DoD, S10 proof):** G1, G4, G5, G6, G9 (and the live
side of G7/G10) are structurally implemented but provable only by the
real run — they stay open until S10.

---

## Status

- Audit-prompt prepared: `out/arc-studio/prompts/260-audit-process-demo.txt`
- Interim adversarial review: **REQUEST CHANGES → resolved** —
  2 Critical + 3 High + 11 Medium verified against code; all C/H +
  10 mediums fixed; gate green
- S9 residual closure: **H5 + M12 + M13 all fixed** (CI-sender
  allowlist, emit-after-commit, partial-unique role seats) — no
  accepted-residual findings remain; gate 111/111
- S9 VERIFY pass (independent reviewer subagent): **APPROVE WITH
  NITS** — every C/H fix verified real and mechanism-correct; one
  dead-typed error surface fixed on the spot (`github.ts` raced-flip
  409 + repo-not-found 404 + `orchestrate.ts` exec-not-found 404
  were plain `Error`s that `ctx.fail` collapsed to 500 — now
  `errorResponse` typed statuses). Remaining nits documented:
  reviewer-factor `find` picks oldest reviewer exec (unreachable —
  the ACTIVE seat never frees); `SUPERSEDED`/`CANCELLED` assignment
  statuses are vocabulary-only (nothing writes them → a terminal
  exec's role seat never re-staffs via `createAssignment` —
  deliberate for the single-operator demo); in-mem seat checks are
  marginally stricter than the partial-index predicate (unreachable —
  creates are always ACTIVE/ASSIGNED); the index's terminal-state
  list is hardcoded in SQL — a future terminal state needs a new
  migration.
- External Arc Studio run: **blocked on `arc-studio login`** (user
  action) — prepared prompt ready; when it completes, its findings
  supersede/extend this file
