# SLICE-260-04 Report — Acceptance & Settlement

**Status**: DONE (code) — server commit `69fc2c1d` on
`epic-260-process-demo`; upstream commit `30e22f7` in
`packages/database-epic-260` (same branch, unpublished). DB:
migration `20261128T1629_process_demo_settlement` applied to
`agentbadge_epic260`.

**Date**: 2026-11-28 · **MYPROJ-3184**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Three-factor verdict | `POST /executions/:id/verdict` — judges the coder exec's LATEST pinned snapshot (never a stale revision, D-260-8): reviewer factor = bound `REVIEW_SUBMITTED` whose `commit_id`/PR-head equals the pinned `headSha` AND `actorLogin` equals the REVIEWER role's bound `githubIdentity` (a coder approving their own PR does not count); CI factor = bound `CI_COMPLETED` on the pinned `headSha` only; verifier factor = `VerifierAdapter` seam (O8: operator-side service, `PD_VERIFIER_ENDPOINT`). `decideAcceptance` collects ALL applicable reasonCodes: CI failed on the pinned sha → `REJECTED`; any missing/dissenting factor → `HOLD`; all three affirm → `ACCEPTED`. Verdict rows are insert-only — decided verdicts never rewrite; keyed resubmits replay (`replayed:true`), bare re-attempts → `VERDICT_IMMUTABLE` 409. |
| Signed verdict | `ProcessDemoAcceptanceVerdict` carries `signature`/`signer`: the verifier's own signature wins; absent it, the `VerdictSigner` seam (EIP-712 under the shared AgentBadgeReceipt domain, `PD_VERDICT_SIGNER_KEY`/`ARC_RECEIPT_SIGNER_KEY`) countersigns the canonical factor body; absent that — honestly unsigned. |
| Reviewer payoff condition | A substantive review (APPROVED **or** CHANGES_REQUESTED) concludes the reviewer's assignment — the reviewer exec walks its legal path to ACCEPTED on ANY verdict that consumed its review (D-260-12), including a task-HOLDING one. |
| Per-participant escrow | `POST /tasks/:id/fund` — one obligation per payable role `(taskId,role)` unique, deterministic `jobRef = keccak256(pd260:taskId:role)` (a retried deposit hits the SAME chain slot), `recipientWallet` snapshotted from the execution binding (D-260-11, never re-derived), shared `correlationId`, condition `FINAL_ACCEPTANCE` (coder) / `REVIEW_COMPLETED` (reviewer). Verifier role is not payable (schema rejects). |
| Settle | `POST /tasks/:id/settle` — per-obligation `approveRelease → release → receipt → matrix status`. Condition evaluated NOW from the bound execution's state; unmet → `CONDITION_NOT_MET:<state>`, zero chain writes. CONFIRMED/RECLAIMED short-circuit replays; a recorded `releaseTxHash` resumes at receipt verification; per-leg errors are contained in the result row, never abort the batch. `pay` econ event at deterministic `seq 99000` (deduped — G14/G30). |
| Status matrix (r2) | `deriveSettlementStatus` is the single authority: confirmed receipt → CONFIRMED; released-on-chain the ledger never settled → INCONSISTENT; reclaimed → RECLAIMED; initiated → PENDING/PENDING_ON_CHAIN/INCONSISTENT(reverted)/UNVERIFIED(receipt-unreachable); nothing → NOT_SETTLED. `POST /tasks/:id/reconcile` re-reads holds+receipts and re-derives — surfaces, never repairs. |
| Task rollup | All-accepted task with funded obligations → `PARTIALLY_SETTLED` until EVERY obligation is CONFIRMED → `SETTLED`; no obligations → `ACCEPTED` (funding is a separate act). |
| Reclaim | `POST /tasks/:id/reclaim{role}` — only via the TaskEscrow lifecycle: held+unapproved → `reclaim` tx → RECLAIMED; post-approve → `RECLAIM_BLOCKED` 409 (VULN-1 — the contract would revert anyway). |
| Production seams | `settlement-adapters.ts`: `ViemEscrowAdapter` (TaskEscrow deposit/approveRelease/release/reclaim + `holds(jobRef)` + receipts, `PD_ESCROW_*` env), `HttpVerifierAdapter` (`PD_VERIFIER_ENDPOINT`), `createVerdictSigner`. Unconfigured → honest `ESCROW_UNCONFIGURED`/`VERIFIER_UNCONFIGURED` 503, never a fake. `settlement-fakes.ts` deterministic doubles for tests. |

## AC matrix

| AC | Evidence |
|---|---|
| Приёмка: reviewer + CI на зафиксированном head_sha + независимый верификатор | `process-demo-04-acceptance.test.ts` AC-1: signed ACCEPTED verdict, coder+reviewer execs terminal; AC-2 × 6: CI-on-other-sha→HOLD(CI_MISSING), CI-failed→REJECTED, no-review→HOLD, self-approval→HOLD, changes_requested→HOLD(+reviewer concluded), verifier-dissent→HOLD. |
| Coder получает выплату только после финальной приёмки | `process-demo-04-settlement.test.ts` AC-1: settle before verdict → CONDITION_NOT_MET, zero approve/release calls; after ACCEPTED → release×2, task SETTLED, `pay` events (counterparty+amountUsdc+jobId asserted). |
| Reviewer получает выплату за завершённый review-ассайнмент | AC-1: reviewer leg CONFIRMED after verdict incl. the changes-requested case (D-260-12 — approve OR justified changes-requested both count). |
| Idempotent settle / replay / no double-pay | AC-3: re-settle → TERMINAL skips, release calls frozen, single `pay` event; fund replay idempotent, different terms → 409 OBLIGATION_TERMS; verdict keyed-resubmit → `replayed:true`, bare → 409. |
| PARTIALLY_SETTLED until all confirmed | AC-2: reviewer release reverted → coder CONFIRMED + reviewer error → task PARTIALLY_SETTLED; heal → resume → SETTLED. |
| Verifier unpaid v1 | AC-4: `role:"verifier"` in fund → 400 (schema enum is coder\|reviewer). |
| Ledger×on-chain matrix | AC-5: receipt-RPC-down → UNVERIFIED (never fabricated "failed"); chain-release without ledger settle → INCONSISTENT on reconcile. |
| Reclaim only via contract lifecycle | AC-6: held+unapproved → RECLAIMED (+ on-chain hold reclaimed); post-approve → 409 RECLAIM_BLOCKED. |
| Unconfigured seams → 503 | AC-7: `escrow:null` → ESCROW_UNCONFIGURED; `verifier` throwing → VERIFIER_UNAVAILABLE typed terminal (exec moves, honest). |
| Verdict pins latest revision | AC-6: rework→snapshot#2 — SHA1 evidence does NOT satisfy it (REVIEWER_MISSING+CI_MISSING); SHA2 evidence → ACCEPTED. |
| Тесты + gate | 74/74 process-demo specs (21 new). tsc ✓ eslint ✓ check:openapi ✓; vitest suite = branch baseline (35 pre-existing, zero process-demo). |

## Design notes / decisions taken

- **Factor truth is evidence-only**: reviewer verdict and CI read bound collector rows — never provider claims, never operator input. The reviewer factor additionally requires `actorLogin === reviewer-exec.githubIdentity` — role independence reaches INTO evidence (the recorded claim `coder approved own PR` stays a row but doesn't satisfy the factor).
- **SHA-pin over time-window**: factors compare `commit_sha`/review `commit_id` to the pinned `headSha`, not `occurredAtMs ≥ pin` — CI/review on the pinned sha can legitimately arrive before the operator pins. A review of an earlier iteration's sha is excluded structurally, closing the S3 debt (`detectSubmission` staleness is now moot for verdicts).
- **Replay-before-state ordering**: the immutable-verdict check runs BEFORE the REVIEW/HOLD state guard — a keyed resubmit returns the original verdict even after the exec went terminal; the state guard only gates NEW verdicts.
- **decideAcceptance collects all codes**: `REVIEWER_MISSING`+`CI_MISSING`+`VERIFIER_DISSENT` can co-report (diagnosis is the point); CI_FAILED on the pinned sha is the only REJECTED path (hard technical fact); everything else HOLDs — rework/resume is operator-driven.
- **O8 resolved**: verifier = operator-side service behind `VerifierAdapter` (`PD_VERIFIER_ENDPOINT` POST /verify → signed outcome); verdict signature falls back to the operator's `VerdictSigner` seam; no separate arbiter UI in v1 — reviewer↔CI conflict is a HOLD for the operator, never auto-arbitrated.
- **Resume semantics everywhere**: fund/settle/reconcile all read `holds(jobRef)` first — a crash between tx-broadcast and row-patch is recovered by the next command; the on-chain hold is the fact, the row trails it honestly (a deposit tx lost between broadcast and record leaves `depositTxHash` null — the hold read IS the chain fact).
- **settleInitiated precedes broadcast**: the ledger records "settle commanded" before `release` — an on-chain released hold with no settle fact is INCONSISTENT (someone released outside this service).
- **Settlement-only rollup**: PARTIALLY_SETTLED/SETTLED are task statuses that only overlay the all-ACCEPTED case — exec states stay the work-truth; the task row adds the money-truth.

## Known gaps / handoff to S5+

- `PD_ESCROW_ADDRESS`/`PD_ESCROW_OPERATOR_KEY`/`PD_ESCROW_RPC_URL` + `PD_VERIFIER_ENDPOINT` — real chain/verifier config lands at demo-run; until then routes answer `*_UNCONFIGURED` (or fakes in tests). TaskEscrow `deposit` requires the operator wallet to hold USDC (poster = operator EOA in the demo).
- Reviewer exec concluding on a task-HOLDING verdict means re-review after rework is operator-visible but the same exec stays terminal — a second review round for the next iteration is an S5 concern (rework economics).
- `HOLD_FOR_OPERATOR` escalation for INCONSISTENT obligations is visible via `/settlement` read — no auto-escalation wiring in v1.
- `postTaskForCrossChain`/`xHolds` (uint256 keyspace) untouched — same-chain bytes32 holds only.
- The `pay` payload is the strict canonical schema (rail/txHash/chainId/jobId/asset) — obligation detail lives on the row; no schema extension invented for the demo.

## Files

- `src/server/lib/process-demo/{settlement-contracts,settlement-fakes,acceptance,acceptance-factors,settlement,settlement-chain,settlement-adapters}.ts`
- `src/server/lib/process-demo/service.ts` (deps: escrow/verifier/verdictSigner; emitOf `amountUsdc`; settlement-aware `rollupTask`)
- `src/server/routes/process-demo/{acceptance,settlement,ctx,index}.ts`
- `tests/process-demo/process-demo-04-{acceptance,settlement}.test.ts` (21 specs)
- `deploy/database/` (contract + migration `20261128T1629_process_demo_settlement` + snapshot sync)
- upstream `packages/database`: `ProcessDemoAcceptanceVerdict`, `ProcessDemoEscrowObligation`, `ProcessDemoSettlementReceipt` + stores (dual impl), CAS `applyPatch`/`applyStatus`
