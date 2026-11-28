# SLICE-260-06 Report — Public Demo Read Model + `/api/demo/*`

**Status**: DONE — server commit `2dee0d2e` on
`epic-260-process-demo`. No DB-package changes (read model is a pure
projection — contract untouched, `deploy/database` unchanged).

**Date**: 2026-11-28 · **MYPROJ-3186**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Anonymous public surface (O5) | Separate router `createProcessDemoPublicRoutes` mounted at `/api/demo/*` — NO `operatorAuth`, no admin key. `GET /api/demo/{tasks,tasks/:id,project,agents,showcase}`. Admin read-model remains under `/admin/process-demo/*`. |
| Whitelist views | `read-model-contracts.ts` — every response shape is a zod schema; handlers return schema-bound types so internal fields are structurally unreachable: operator principals (`assignedBy`/`recordedBy`/`decidedBy`/`classifiedBy`), `sessionRef`, `payload`/`payloadHash`, `keyHash`, `registryTx`/`registryAddress`, internal ids. The pinned `snapshot` in `verification` is re-projected to `{iteration,prNumber,headSha,baseSha,submittedAtMs}` — a recursive banned-key scan in tests caught `recordedBy` leaking through the raw row and the fix is whitelist projection, not a denylist filter. |
| Consistent snapshot reads | Every view assembles inside ONE `stores.atomic` scope (`buildTaskView`/`assembleTaskView`, `projectView`, `agentsView`, `showcaseView`) — in-memory = global mutex, PG = one transaction. A response never mixes two moments in time (AC-2). Atomic-scope reuse via `assembleTaskView(task, deps, s)` inside aggregates — calling `buildTaskView` inside `atomic` would deadlock the in-mem mutex. |
| ETag / 304 | Strong etag `"pdemo-<sha256[:24]>"` over the PROJECTION payload only — `meta.computedAtMs` moves every request, the payload moves only when sources do. `If-None-Match` → 304; `cache-control: public, max-age=0, must-revalidate`. Responses go through `c.json`/`c.body` (never a raw `new Response`) so middleware-set headers merge. |
| Polling contract | Every response carries `meta{scope,computedAtMs,pollAfterSeconds:5}` — clients poll, never stream (D-260-18). |
| Rate limiting | `createRateLimiter` middleware on `/api/demo/*`, per-route table `DEMO_ROUTES`, `max: deps.demoRateLimitMax ?? 60`, `x-ratelimit-*` triplet on 200s AND 429s. Anonymous-bucket semantics (IP-keyed). |
| Three separate status axes | `task.status` (rollup) + `verification{state,decision,reasonCodes,factors,snapshot,decidedAtMs,signature,signer}` + `settlement{state,obligations[]}` rendered side-by-side — `PARTIALLY_SETTLED` surfaces as `settlement.state="partially_settled"` with `economics.actualPaid` from CONFIRMED legs only (never "paid in full"). `DemoTaskView` also carries `executions[]`, `estimate`, `economics` (the S5 projection — ONE money semantics), `timeline`. |
| Aggregates (G23/G24) | `projectView` = Σ task views (`estimatedTotal/settledTotal/refundedTotal/pendingTotal`, status histogram); `agentsView` = per-agent cards (executions, `earnings{settled,pending}`, bound wallet from the paid execution snapshot); `showcaseView` = pinned canonical run (operator pin → else latest task fallback). |
| Reconcile endpoint | `GET /admin/process-demo/demo/reconcile` — `reconcileDemo` re-derives project totals from RAW store rows (latest estimates, obligation statuses) and per-agent earnings from CONFIRMED obligations grouped by bound execution, then diffs both against the public aggregates — `{ok,checks[]}` names every drift. Two independent paths to the same numbers; the aggregate is only as true as this check says it is. |
| Timeline | `read-model-timeline.ts` — per-task event spine from econ-ledger kinds + submission/verdict/settlement milestones, public-shaped (no principals). |

## AC matrix

| AC | Evidence |
|---|---|
| Ответы только по whitelist — внутренних полей нет | `process-demo-06-read-model.test.ts` AC-1: recursive `BANNED_KEYS` scan over `/tasks`, `/tasks/:id`, `/project`, `/agents`, `/showcase` — caught `verification.snapshot.recordedBy`; after whitelist projection the full surface is clean. |
| ETag+304, ни один ответ не смешивает моменты | AC-2: second poll with `If-None-Match` → 304 + etag re-sent; after a state change (launch) the etag changes and a full body returns; all views read under one atomic scope. |
| Aggregates == Σ task-level; reconcile = machine check | AC-3: `project.estimatedTotal`==Σ estimates, `settledTotal`==Σ CONFIRMED; per-agent `earnings.settled`==Σ CONFirmed obligations on their execs; `/demo/reconcile` → `{ok:true}` with all checks matching. |
| Три статус-оси раздельно | AC-4/AC-6: coder-verdict task renders `verification.state="decided"` + `settlement.state="settled"` + task `status="SETTLED"`; reverted reviewer leg → `status="PARTIALLY_SETTLED"`, `actualPaid="25"` (coder leg only) — half-paid never reads as paid. |
| Anon polling лимитится | AC-5: `demoRateLimitMax:3` → 3×200 (with `x-ratelimit-limit:3` header) then 429; retryAfter present. |
| Showcase = canonical run | AC-7: pinned task id → showcase serves it; no pin → latest-task fallback; empty project → `task:null` honest empty. |
| Tests + gate | 97/97 process-demo specs (9 new). tsc ✓ eslint ✓ check:openapi ✓ (public paths now in `openapi.yaml`); vitest suite = branch baseline (~35 pre-existing, zero process-demo). |

## Design notes / decisions taken

- **ETag over payload, not envelope** — hashing `meta.computedAtMs` would make the tag unstable by construction (a fresh timestamp each request → 304 can never fire). The projection payload IS the version: identical sources → identical tag.
- **Whitelist = schema, not filter** — the contracts file defines the COMPLETE public shape; the view builders can only produce schema fields. A denylist approach (`delete row.recordedBy`) is what the recursive scan exists to catch regressions of.
- **No stored snapshot table** — idempotent regeneration = deterministic recompute under one atomic read; the source rows are the truth (D-260-18 polling model — clients re-fetch, they don't hold cursors).
- **Reconcile reads BOTH paths inside one atomic scope** — same consistent snapshot for path A (public aggregates) and path B (raw sums) so a drift can't be an artifact of mid-check writes.
- **Rate-limit headers need Hono response helpers** — a bare `new Response` replaces `c.res` and drops `#preparedHeaders` (where the limiter wrote `x-ratelimit-*`); `c.json`/`c.body` merge them. Found by test, fixed in `sendSnapshot`.
- **Partial-settle honesty** — a substantive review closes the reviewer exec, so the only real `PARTIALLY_SETTLED` is a leg that diverges on-chain; the test reverts the reviewer release exactly like S4.

## Known gaps / handoff to S7+

- `/api/demo/*` is spec'd but currently mounts only in the app composition used by `registerCoreRoutes` — verify deploy-time wiring + CORS policy for the public origin before the demo.
- `showcaseView` fallback is "latest task" — the operator pin is a store row (`showcasePin`), not yet a public admin endpoint to set it from outside seeds.
- Timeline is ledger+milestone derived — no prose narration layer (that's S8 demo content, by design).
- `pollAfterSeconds:5` is a constant — no adaptive backoff for idle vs active tasks yet.
- Reconcile reports drifts but doesn't self-heal — an `ok:false` is a signal for the operator, not an auto-fix (correct for a demo read model).
- Agent cards derive from bound executions; an agent with assignments but zero launched execs renders with empty `earnings` — intentional (no payout facts yet).

## Files

- `src/server/lib/process-demo/{read-model-contracts,read-model,read-model-timeline,read-model-agg}.ts`
- `src/server/routes/process-demo/{public,demo,index}.ts`, `src/server/routes/index.ts` (mount)
- `tests/process-demo/process-demo-06-read-model.test.ts` (9 specs)
- `openapi/openapi.yaml` (regenerated — public paths)
