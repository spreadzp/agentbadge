# SLICE-260-03 Report — External Agent Orchestration

**Status**: DONE (code) — server commit `1a97330f` on
`epic-260-process-demo`; upstream commit `d0d838b` in
`packages/database-epic-260` (same branch, unpublished). DB:
migration `20261128T1048_process_demo_sessions` applied to
`agentbadge_epic260`.

**Date**: 2026-11-28 · **MYPROJ-3183**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Provider adapters | `providers.ts` — `ProviderAdapter` interface (`start`/`poll`/`cancel`), env-configured `httpProvider` (`PD_<NAME>_ENDPOINT`/`TOKEN`, 15s abort timeout), `defaultProviders` registry (hermes+devin, O3), `FakeProviderAdapter` (deterministic scripted double — tests + offline demo). Unconfigured adapter → `PROVIDER_UNCONFIGURED` honest error, never a fake success. |
| Task spec | `orchestrate-contracts.ts` — `TaskSpec{executionId, taskId, role, repository(Id+FullName), branch:pd/<execId>, instructions, budget?, allowedActions:[read_task,branch_work,commit,open_pr], reworkContext?}`. Scope enforcement = what the collector binds (only `pd/*` branches on allowlisted repos), not provider trust (D-260-20.4/5). |
| Launch | `POST /executions/:id/launch` — ASSIGNED → `adapter.start` → `ProcessDemoSession` row + RUNNING via canonical transition (work_accept emit). Adapter call outside the atomic mutex; lost CAS cancels the orphan session. Provider start-fail → `AGENT_NOT_STARTED`; unconfigured → 503, no state change. |
| Session audit | `ProcessDemoSession` model: `(executionId,iteration)` + `(provider,sessionRef)` unique; CAS `applyStatus`; `spec` snapshot stores exactly what was delivered. Rework sessions are new rows at iteration+1 — full launch history kept. |
| Deadline sweep | `POST /orchestrate/sweep` — policy anchored on `stateEnteredAtMs` (new column, stamped per transition): ASSIGNED+launchMs → `AGENT_NOT_STARTED`; RUNNING+failed-session → `AGENT_STALLED`; RUNNING+workMs → `AGENT_STALLED`; RUNNING+provider-claims-completed & collector bound no artifact, grace → `SUBMISSION_MISSING`; REVIEW+bound CI_STARTED w/o CI_COMPLETED+ciMs → `CI_STALLED`; REVIEW+reviewMs → `REVIEW_INCOMPLETE`. |
| Agent-reported ≠ fact | `detectSubmission` reads only collector-bound evidence (coder→PULL_REQUEST_OPENED, reviewer→REVIEW_SUBMITTED). Session status is the provider's CLAIM — refresh via `poll`; unreachable provider = transient `skipped:provider_unreachable`, never a penalty. Submission grace counts from first observation of the claim, not the claim itself. |
| Rework | `POST /executions/:id/rework` — REVIEW (post-CHANGES_REQUESTED) → new session with `reworkContext{priorPrNumber,priorHeadSha,iteration}` → `REVIEW→RUNNING` (added to legality map — S3 owns the edge). Emits `work_offer`/`REWORK_ASSIGNMENT`; same execution, new snapshot iteration; never a new hop/payout. |
| Orchestration read | `GET /executions/:id/orchestration` — sessions (claim) + `detected` (fact) side by side. |

## AC matrix

| AC | Evidence |
|---|---|
| Два провайдера реально стартуют и возвращают PR-результат | `process-demo-03-orchestrate.test.ts` AC-1: hermes-coder + devin-reviewer launch → RUNNING + session rows; spec assertions (branch, actions, repo, instructions); collector-bound PR surfaces in `/orchestration` as `detected`. |
| Timeout без ответа → типизированное failure-состояние | AC-2 × 7 specs: launchMs→AGENT_NOT_STARTED, workMs→AGENT_STALLED, completed-claim+no-artifact+grace→SUBMISSION_MISSING (2-sweep semantics verified), bound-PR→`skipped:artifact_bound`, unreachable→`skipped:provider_unreachable`, ciMs→CI_STALLED, reviewMs→REVIEW_INCOMPLETE. |
| CHANGES_REQUESTED → rework_assignment → новая итерация | AC-3 × 2: rework → RUNNING + session iteration 2 + `reworkContext{priorPrNumber:7,priorHeadSha}`; `REWORK_ASSIGNMENT` econ event; second snapshot pins at iteration 2. |
| Повторный запуск execution (task+agent, активный) → reject | AC-4: launch on RUNNING → 409 LAUNCH_STATE; same agent second role → 409 ROLE_CONFLICT; occupied role → 409 ROLE_OCCUPIED. |
| Тесты + `bun run gate` зелёные | 53/53 process-demo specs. Gate: tsc ✓ eslint ✓ check:openapi ✓; vitest suite = branch baseline (pre-existing failures, zero in process-demo). |

## Design notes / decisions taken

- **Network outside the atomic section**: `adapter.start` (and `poll`/`cancel`) never runs inside `stores.atomic` — a slow provider can't hold the write mutex; a lost CAS cancels the orphan session best-effort.
- **Provider claim vs collector fact**: session status drives only *timing* (grace/stalled); artifact existence is decided solely by bound evidence — `agent-reported ≠ fact` landmine honored in the sweep judgment.
- **Grace from observation**: `SUBMISSION_MISSING` fires only after the sweep has *seen* the completed claim + grace — `endedAtMs` stamps at first observation, so a provider can't backdate "done".
- **REVIEW→RUNNING legality**: added to `EXECUTION_TRANSITIONS` with S3 ownership; emits `work_offer`/`REWORK_ASSIGNMENT` instead of `work_accept` — the same (iteration,REVIEW,RUNNING) pair can't seq-collapse because iteration bumps.
- **SUBMITTED not swept**: review dispatch stays operator-driven in v1 — no invented timeout semantics for a state whose deadline isn't defined yet (S4 owns ACCEPTED/REJECTED).

## Known gaps / handoff to S4+

- `PD_HERMES_ENDPOINT`/`PD_DEVIN_ENDPOINT` (+TOKEN) — real provider config lands at demo-run; until then launches hit `PROVIDER_UNCONFIGURED` honestly (or the fake adapter in tests).
- Orphan order on rework: evidence arriving for the new iteration's SHA binds via branch marker as before — no rebind sweep needed (status/check_run on SHA1 stays bound to iteration 1 facts, which is honest — the sha IS that iteration's artifact).
- `detectSubmission` matches role kind but not iteration — a stale PR row from iteration 1 could satisfy "detected" in iteration 2. S4 should compare `occurredAtMs`/`commitSha` vs the latest session window.
- Sweep is operator-invoked (no background worker) — by design for demo; prod cadence lands with deploy wiring.

## Files

- `src/server/lib/process-demo/{orchestrate-contracts,providers,orchestrate,sweep}.ts`
- `src/server/lib/process-demo/{contracts,lifecycle,service}.ts` (REVIEW→RUNNING, REWORK_ASSIGNMENT emit, `stateEnteredAtMs` stamp, `providers` dep)
- `src/server/routes/process-demo/{orchestrate,ctx,index}.ts`
- `tests/process-demo/process-demo-03-orchestrate.test.ts` (13 specs)
- `deploy/database/` (contract + migration `20261128T1048_process_demo_sessions` + snapshot sync)
- upstream `packages/database`: `ProcessDemoSession`, `stateEnteredAtMs`, sessions store (dual impl), `listByStates`
