# SLICE-260-05 Report — Rework Lifecycle & Economic Model + Resource Metering

**Status**: DONE (code) — server commit `23f4b296` on
`epic-260-process-demo`; upstream commit `4474121` in
`packages/database-epic-260` (same branch, unpublished). DB:
migrations `20261128T1654_process_demo_economics` +
`20261128T1655_process_demo_economics_taskid` applied to
`agentbadge_epic260`.

**Date**: 2026-11-28 · **MYPROJ-3185**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Iteration lifecycle (G15–G17) | Rework path from S3 kept: REVIEW → new provider session (iteration+1, spec carries `reworkContext{priorPrNumber,priorHeadSha}`) → new SubmissionSnapshot → fresh review+CI+verifier on the NEW pinned sha. Old snapshots/verdicts stay insert-only history — the verdict judges `at(-1)` pin only. |
| `TaskEstimate` (immutable) | `POST /tasks/:id/estimate` — insert-only, versioned; a revision REQUIRES `reason` (G26 audit trail for budget bumps); `GET /tasks/:id/estimates` returns full history + current. `{currency,total,roleBudgets{coder,reviewer},includedReworkIterations}` per row. **Frozen before start (D-260-15): `launchExecution` 409 `ESTIMATE_REQUIRED` without one** — enforced server-side in orchestrate.ts, not by convention. |
| Rework limit (G25) | `reworkExecution` (moved to `rework.ts`) compares used rounds (`sessions.length-1`) vs `includedReworkIterations` for coder execs: at limit → `REVIEW→HOLD_FOR_OPERATOR` (new edge in `EXECUTION_TRANSITIONS`), `reworkLimited:true`, NO session, NO launch. Operator resolves via `HOLD_FOR_OPERATOR→HOLD|CANCELLED` or a new estimate version. `includedReworkIterations:0` → even the first rework parks. |
| `TaskEconomics` | `GET /tasks/:id/economics` — projection, not a ledger: `payment{estimated,estimateAtLaunch,estimateVersions,escrowed,settled,refunded,actualPaid,delta,deltaPct,obligations}`, `resource{executions[],budgetEvents[]}`, `performance{rework{includedReworkIterations,reworksUsed}}`. `actualPaid` = Σ CONFIRMED obligations ONLY; `escrowed` = held holds; `refunded` = RECLAIMED; decimal strings everywhere (6-dp atomic bigint internally, never float); `deltaPct` = `"N/A"` on estimate=0 (no division by zero). |
| `SliceEstimate` (tokens) | `POST /executions/:id/estimate` — versioned, insert-only; `{complexityEstimate?,roleRequirement,estimatedInputTokens,estimatedOutputTokens,reward{amount,currency},estimationVersion}` stay separate fields (r6). Revision needs `reason` — it IS the operator extra-budget approval (G40). `GET /executions/:id/estimates` = history. |
| `ExecutionUsage` | `POST /executions/:id/usage` — append-only fact, unique `(executionId,operationId)`: a re-report replays the ORIGINAL row (`replayed:true`), never rewrites, never double-counts. `source: agent_reported\|provider_reported\|verified` + `provider`/`model`/`recordedAtMs` recorded; four token categories (input/output/cachedInput/reasoning) NEVER collapse (G35–G36); budget basis = input+output only (cached/reasoning are provider subsets). |
| Budget signals (G38–G40) | `BUDGET_WARNING` ≥80% / `BUDGET_EXHAUSTED` ≥100% of the slice estimate's in+out budget — `ProcessDemoBudgetEvent` rows, unique `(executionId,estimateVersion,kind)`: a crossing records once, a jump past both bands lands both events in one call, a NEW estimate version opens a NEW epoch (events re-fire under v2). Recorded FACTS — no auto-penalty, no auto-pay. `budgetSignal` recomputed live on every usage read/write. |
| Overrun classification | `POST /executions/:id/overrun` — reference vocabulary `{estimation_error,context_overhead,inefficient_execution,model_limitation,scope_change,rework}`; rejected (400) when actual usage ≤ budget (can't invent an overrun) and off-vocabulary; append-only — re-classification adds a row, `latestByExecution` wins the read. Snapshots `{usedTokens,budgetTokens,classifiedBy}` at write time. |

## AC matrix

| AC | Evidence |
|---|---|
| Estimate заморожен при старте; правка создаёт новую версию, старая в истории | `process-demo-05-economics.test.ts` AC-1: launch without estimate → 409 `ESTIMATE_REQUIRED`; revision without reason → 400, with reason → v2, v1 stays in `versions[]`; `estimateAtLaunch` reports the version live at first launch. |
| Rework сверх лимита → `HOLD_FOR_OPERATOR` | `process-demo-05-metering.test.ts` AC-7: included=1 → first rework RUNNING (session iter 2), second → `reworkLimited:true` + `HOLD_FOR_OPERATOR` + `session:null`; included=0 → first rework parks; `HOLD_FOR_OPERATOR→HOLD` resume edge legal. |
| Rework не меняет payouts | AC-8: rework → new pin → ACCEPTED → settle → `results` = coder+reviewer CONFIRMED exactly once; `payment.actualPaid="35"`, `performance.rework.reworksUsed=1`. |
| Usage: источник + категории без схлопывания | AC-4: `agent_reported`/`provider_reported`/`verified` recorded on the row; `cachedInputTokens`/`reasoningTokens` kept in totals but OUT of `usedTokens` basis; same `operationId` → `replayed:true`, original row wins, totals unchanged. |
| Token usage и USDC settlement не смешиваются | economics AC-3: `payment` has no token fields, `resource` has no money fields; `actualPaid` derives only from CONFIRMED obligations; reclaim → `refunded`, never `settled`; estimate=0 → `deltaPct:"N/A"`. |
| Budget signals + overrun vocabulary | metering AC-5: NONE→WARNING@85%→EXHAUSTED@105% events once per epoch, replay adds nothing, v2 re-fires under new version. AC-6: no-overrun → 400, off-vocabulary → 400, classify → recorded `{used,budget}`, re-classify appends (2 rows, latest read wins). |
| Fund defaults из estimate | economics AC-2: `fund {}` → obligations `{coder:"25",reviewer:"10"}` from roleBudgets; explicit obligations override; no estimate + no obligations → 409 `ESTIMATE_REQUIRED`. |
| Тесты + gate | 88/88 process-demo specs (14 new; S3/S4 setups updated for launch-requires-estimate). tsc ✓ eslint ✓ check:openapi ✓; vitest suite = branch baseline (~35 pre-existing, zero process-demo). |

## Design notes / decisions taken

- **Estimate gate at launch, not at assign** — D-260-15 says "fixed before start"; launch is the last safe boundary (assignments may exist while economics are still being negotiated). Enforced in `launchExecution`, so tests and future callers can't skip it.
- **Two versioned estimate kinds, two economies** — TaskEstimate (USDC) gates launch + seeds funding; SliceEstimate (tokens) bounds usage. They never share a row or a metric — `taskEconomics` is a read-only projection assembling all three economies side-by-side (D-260-16), each section keeping its own units.
- **Budget basis excludes cached/reasoning** — providers report cached-input and reasoning as subsets of the primary categories; summing all four would double-count. The categories still persist and report separately (G35/G36) — the budget math uses `input+output` only.
- **Signal epoch = estimate version** — events dedupe on `(executionId,estimateVersion,kind)`: an operator-approved bump (v2) intentionally re-fires crossings under the new budget — the history of "we crossed 80% twice under different budgets" is preserved, not collapsed.
- **Overrun requires overrun** — classification 400s when `used ≤ budget`: the vocabulary exists for actual variance only, never for speculative blame. Append-only rows make re-classification an audit trail, not a rewrite.
- **Rework-limit parks, never fails** — `HOLD_FOR_OPERATOR` is a parking state with legal resume edges (`→HOLD|→CANCELLED`), not a terminal: the operator decides between a new estimate version (more included rounds) or cancel. Sessions are the honest round-counter (provider starts = real work).
- **`resolveFundingPlan` in settlement-chain.ts** — the estimate→obligations default is a funding-plan concern; extracting it kept `settlement.ts` under the 300-line cap without touching settle semantics.

## Known gaps / handoff to S6+

- `BUDGET_WARNING`/`EXHAUSTED` are recorded facts with read endpoints — no notification/webhook fan-out yet; the S6 read-model is the surfacing layer.
- `HOLD_FOR_OPERATOR` park has no auto-escalation timer — operator resolves manually (sweep doesn't touch it; by design — an operator decision, not a deadline).
- Usage ingestion is operator-POSTed in v1 — no provider-side usage pull yet (the `provider_reported`/`verified` sources are schema-ready; a provider-poll sweep is a later slice).
- `estimateAtLaunch` uses `createdAtMs ≤ firstLaunch` — honest for this demo (single-operator timeline); a multi-clock deployment should record the launch-bound version explicitly on the execution row.
- The rework-limit counts CODER sessions only — reviewer rework isn't a paid-iteration concept in v1 (the reviewer exec concludes on any substantive review; a second review round after coder rework rides the same obligation).
- `reward` on SliceEstimate is recorded but not wired into obligations — payment authority stays TaskEstimate+escrow (reward is the r6 display field, not a second money path).

## Files

- `src/server/lib/process-demo/{economics-contracts,economics,metering,rework}.ts`
- `src/server/lib/process-demo/{orchestrate,settlement,settlement-chain,contracts,service}.ts` (estimate gate, funding plan, HOLD_FOR_OPERATOR edge, rollup)
- `src/server/routes/process-demo/{economics,metering,index}.ts`
- `tests/process-demo/process-demo-05-{economics,metering}.test.ts` (14 specs) + S3/S4 setup updates
- `deploy/database/` (contract + migrations `20261128T1654/1655_process_demo_economics*` + snapshot sync)
- upstream `packages/database`: `ProcessDemoTaskEstimate`, `ProcessDemoSliceEstimate`, `ProcessDemoExecutionUsage`, `ProcessDemoBudgetEvent`, `ProcessDemoOverrunClassification` + stores (dual impl)
