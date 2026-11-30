# Re-Review Findings: process-runtime (EPIC-245) round 6 (confirmation delta)

Prefix `pr/` = `src/server/lib/process-runtime/`. Read in full: every file in the brief, plus the R5 review. Not provided, so unverified: the econ-ledger domain (`settleHop`, `handoffHop`, `shipmentState`, event `actor` semantics), `capabilityGate`/`operatorAuth`, the Postgres schema, `steps/index.ts`, `workflows/index.ts`. Reproduced locally against the in-memory journal (kernel files copied with `zod` pointed at the v4 entry): retry route collision (H-1), walletless gate flood (H-2), deferral cap burn (M-1), system-root retry (M-3), retry row flood (M-4), sanitizer leak (M-6), jitter sign (nit). Postgres-only behaviour was not run.

## Verdict
**REQUEST CHANGES.** No new Critical. R5-H-1 and R5-H-4 are closed. R5-H-2 is fixed in the kernel but unreachable through the ops route (new R6-H-1), R5-H-3 and R5-H-6 are only partly closed, and R5-H-5 stays open on its cross-process half. One R5 fix regressed (sanitizer, R6-M-6).

Most of this stays conditional on code that is not wired (`authenticateActor` is deny-all, no `startProcess` or `dispatch` caller, no `GatePort`). Do not point the supply-chain executor at live funds until R6-H-1 to R6-H-4 are closed.

## High

### R6-H-1. The second operator retry of a step can never run: the sys command id collides (R5-H-2 chain-walk is unreachable)
- `ops/process.ts:247-269` picks `lastFailed` = newest FAILED row on the step, sets `retryOf = lastFailed.commandId`, and computes `occurrence` as the count of RetryStep rows whose `retryOf` equals that row.
- First retry: `lastFailed` = the original O, count 0, id `sys:RetryStep:<pid>:<step>:0`. If it fails, the RetryStep row R1 is now the newest FAILED row.
- Second retry: `lastFailed` = R1, count of rows with `retryOf === R1` is 0, so the id is `...:0` again. `dispatchSystem` hits `ins.duplicate` (`dispatch.ts:269-280`), the payload (`retryOf`) and `issuedAt` differ, and the result is `REPLAY_MISMATCH`.
- Repro (local): original FAILED, `retry1 FAILED SC_DOMAIN_ERROR`, `retry2 DENIED REPLAY_MISMATCH`, `retry3 DENIED REPLAY_MISMATCH` on the identical id; the executor ran twice in total.
- Impact: same dead end as R5-H-2, one layer up. A money step whose first retry hits `NEEDS_RECONCILE` again or `LEDGER_UNAVAILABLE` stays FAILED. The per-`retryOf` occurrence (R5-M-2 fix) resets the counter for every new failure, while the id carries only (kind, pid, step, occurrence).
- Fix: have the route resolve the ROOT failed domain row (newest FAILED non-system row, following `retryOf`), send `retryOf = root.commandId`, and count RetryStep rows with that same `retryOf`. Then R1 is `:0`, R2 is `:1`, and chain depth stays 1 (also removes the 8-hop ceiling in `checks-retry.ts:12`, see Q1). Add a route test through the real `dispatchSystem`: FAILED, retry FAILED, retry DONE.

### R6-H-2. Row flood (R5-H-3) is still open through steps the role map leaves `any`
- `sc-actors.ts:73-80` returns `any` for every step whose type does not start with `supply-chain.`, which includes `system.gate` inside `sc:` pids. `checks-actors.ts:151-166` only demands a wallet when the step is money, and `system.gate` is not. A walletless authenticated actor therefore passes ownership on `gate-<i>` (allowedKinds is `["CompleteStep"]`, `supply-chain.v1.ts:49-52`).
- With no `GatePort`, `gate.ts:55-61` answers DEFERRED, so every request leaves a PENDING row. The sibling gate counts RUNNING rows only (`dispatch-replay.ts:255-260`, `checks.ts:229-234`), so nothing refuses the next one.
- Repro (local): one walletless actor, 1,999 requests, then `DENIED HISTORY_TRUNCATED` for everyone, including the owner. 1,999 PENDING rows remain and the sweeper re-drives each every 60 s.
- Same class: `offer` is `any` (`sc-actors.ts:85-92`), so a wallet-bearing stranger lands CANCELLED rows with invalid payloads until offer is DONE. Nonexistent steps are refused pre-insert and do not land rows (good).
- Impact: any authenticated caller freezes a live pid once handoff-i is done; recovery is the initiator's `CancelProcess` only. HISTORY_TRUNCATED also blocks `RetryStep`.
- Fix: system.* steps inside `sc:` pids should resolve to the initiator or `none` for domain kinds, not `any`. Add a per-pid cap on PENDING rows per step (refuse pre-insert, like the RUNNING check), a per-actor rate limit, and make the history window cheap to survive (latest terminal row per step, DB-side).

### R6-H-3. `offer` is first-caller-wins and `authorizeStart` does not authenticate anyone (R5-H-6 residual)
- Role-bound owners are real for accept, handoff, settle and verify (the adapter's `hopScopeOk`, `sc-state.ts:112-130`, forces `payload.hopIndex === step.config.hopIndex`, so the spend path is closed). `offer` is `any` (`sc-actors.ts:23-24,85-92`): the first wallet-bearing caller on `sc:<S>` becomes the ledger client and chooses receivers and amounts (`supply-chain.ts:131-137`). `instance.initiator` already carries a deployment-chain wallet (`process-runtime-deps.ts:181-194`) and is not used.
- `authorizeStart` (`process-runtime-deps.ts:143-197`) receives no authenticated caller (`instance.ts:79-91,212-220`), so it can only check the initiator's shape. The comment "authenticates the initiator now" is not true; a future route can register any wallet-bearing initiator, including a victim's, as cancel authority and pin `hopCount`. A later honest start gets `REPLAY_MISMATCH` (`instance.ts:256-269`).
- Impact: shipment hijack and denial of service on a known `shipmentId` (`sc:<id>` is derivable). The victim's later offer lands `SC_EFFECT_FOREIGN` (`sc-reconcile.ts:79-87`).
- Fix: bind `offer` to `instance.initiator`; pass the authenticated caller into `authorizeStart` and require equality; normalize `shipmentId` once (case) at start and in `boundShipmentId`.

### R6-H-4. Double-settle window across processes and crashes (R5-H-5 carried, conditional on the domain)
- The orphan registry (`orphans.ts:24`) is module-scoped and money-only. `ctx.idempotencyKey` (`dispatch-exec.ts:198`) is still read by nothing (grep: only `ports.ts:59` declares it; `supply-chain.ts` never forwards it to `settleHop`/`handoffHop`).
- Code path: a replica or an ops-route retry on another process, or a restart after the transaction was broadcast but before the ledger `pay` event, finds no mark in `reconciled()` (`sc-reconcile.ts:140-146`) and calls `settleHop` again. Whether that double-spends depends on the unseen domain hop dedup (the header in `orphans.ts:9-13` asserts it dedups on `hop.jobId`; not verified, and the reconcile read is not under a hop lock in this file set).
- Fix: forward a step-scoped key into the domain and the chain executor (with an epoch so a proven non-effect can mint a new one), do the reconcile read under the domain hop lock, and add the domain test that two concurrent `settleHop` calls for one hop produce one transfer.

## Medium

### R6-M-1. Ledger-read deferrals burn the effect cap, so 5 deferrals fail a step `NEEDS_RECONCILE` without a call (R5-M-4/M-5 partial)
`markEffectBound` runs before `executor.execute` (`dispatch-exec.ts:157-168`) and `deferredRead` returns inside the adapter after it (`sc-state.ts:187-195`). `reschedule` preserves `result.effectAttempts` (`repository.ts:299-309`). Repro (local, always-DEFERRED money executor): attempts 1-5 each bump the counter; the next claim lands `FAILED NEEDS_RECONCILE` at `dispatch-preexec.ts:208-216`. `MONEY_DEFER_MAX = 12` (`dispatch-outcome.ts:65,228`) is unreachable, and the reason code is wrong. About 2.5 minutes of ledger outage fails every in-flight money step. Fix: move the marker after the first domain-bound moment (adapter returns a "domain call imminent" signal), or decrement on DEFERRED.

### R6-M-2. A transient ledger error in the role lookup becomes a sticky terminal denial
`sc-actors.ts:93-96` turns a thrown `shipmentState` into `{kind:"none"}`, which `ownership` maps to `STEP_LOCKED` (`checks-actors.ts:141-146`). Pre-insert that is a harmless refusal; post-claim (`preexec.ts:113-115`) it lands a CANCELLED row, so a legitimate command (or a RetryStep, whose ownership re-run also swallows the error) is permanently denied for that commandId. The check-error backoff (`preexec.ts:72-111`) exists for exactly this and is bypassed. Fix: let the lookup throw, or return `undefined` (ACTOR_LOOKUP_UNRESOLVED) and treat that as CHECK_ERROR after claim. Side effect: foreign callers distinguish `STEP_LOCKED` (no plan, or hop absent) from `ACTOR_MISMATCH` (plan exists), leaking plan existence and hop count.

### R6-M-3. Failed system-kind commands can no longer be retried (R5-M-1 regression); the leg's system branch is dead
`resolveRetrySource` returns only non-system commands (`checks-retry.ts:76`), so `checks-actors.ts:225` is unreachable. A failed `TimeoutStep` (`STEP_TIMEOUT`) or `WakeStep` row is a system root without a `retryOf`, which lands `RETRY_SOURCE_MALFORMED`. Repro (local): `system.timeout` FAILED, then RetryStep with `retryOf` = that row: `DENIED RETRY_SOURCE_MALFORMED ... is a system envelope without a retryOf link`. Fix: when the root is a system kind and carries no `retryOf`, return it as the source (it retries as SYSTEM, no actor leg).

### R6-M-4. The retry route has no "step is FAILED" precondition, so an operator loop floods rows
`dispatchSystem` has no pre-insert gate (`dispatch.ts:240-283`) and the route checks only `STEP_ID_RE` (`ops/process.ts:218`). With no FAILED row, `lastFailed` is undefined, every earlier undefined-`retryOf` row counts toward `occurrence`, so each POST mints a new id and lands a CANCELLED `RETRY_NOT_FAILED` row. Repro (local): 5 POSTs, 5 rows. A scripted retry loop reaches HISTORY_TRUNCATED. Fix: 409 when no FAILED row exists, 404 for a step not in the definition, before dispatching. Also unverified against Postgres: `issuedAt` is set from `lastFailed.createdAt` (`:269`) and parsed by `z.iso.datetime({ offset: true })` (`commands.ts:118`); if the codec returns `2026-11-30 12:00:00+00`, every retry dies at parse. Send `new Date(createdAt).toISOString()`.

### R6-M-5. The orphan grace is anchored at call entry, and the config lets a timeout exceed it
`markOrphanLive` stamps `now + 300 s` at entry (`orphans.ts:44`, `dispatch-exec.ts:173`). `PROCESS_EXECUTOR_TIMEOUT_MS` may be 600,000 (`config/env/process-runtime.ts:32-43`). With a timeout above 300 s the mark has expired before the timeout fires, and the requeued row re-enters one second later. Fix: re-mark at the timeout moment (`applyOutcome` when `isTimeout`) so grace counts from the abandonment, and cap the timeout at less than the grace. Also: money-only (a non-money step that times out is terminal FAILED and re-runs only by operator retry or lease recovery, which is at-least-once; `notify.ts` documents it, `system.gate` and future domains do not).

### R6-M-6. Sanitizer regression (R5-M-12): unlabeled 64-hex is kept after any word ending in `h`, `tx`, `log`, `block`
`HEX_LABEL_RE` (`text.ts:24-25`) has no left word boundary, so `with `, `length `, `path `, `both ` count as labels. Repro (local): `sanitizeEcho("failed to sign with 0x<64 hex>")` returns the key unchanged, same for `invalid key length <64 hex>`; `private key <hex>` redacts correctly. These strings reach `lastError`, `result.message` and the ops GET. Fix: anchor labels with `\b`, require a separator or whitespace boundary, and drop the one-letter `h`. (Mnemonic handling was not verified, local output masked it.)

### R6-M-7. Ownership reads `payload.hopIndex`, the adapter reads `step.config.hopIndex`
`sc-actors.ts:97-121` keys accept, handoff and verify on the caller's payload. A participant can name a hop whose role-holder they are, pass the gate on another step, and be refused by `hopScopeOk` (CANCELLED row), so this is a flood and signalling issue, not a spend bypass. For `verify`, an out-of-range `hopIndex` resolves to the client (`?? state.client`). Fix: read `ctx.step.config.hopIndex`. Also, `roleWalletActor` keeps the first 8 caller namespaces (`:50`); a caller whose deployment-chain ref is ninth or later is denied `ACTOR_WALLET_REQUIRED`. Build the expected ref from the deployment chain id instead.

### R6-M-8. Unthrottled read amplification per command
Per foreign command pre-insert: dedup point read, `instances.get` (init point read plus up to 5,000 rows, `instance-project.ts:177`), `shipmentState` light read (`sc-actors.ts:93`), and a 2,001-row history read (`dispatch-replay.ts:239`). The same again post-insert and in the retry leg. No per-actor limit or cache. Fix: per-actor rate limit at the route, cache the plan read per (pid, version of events), and read instance state once per request.

### R6-M-9. Start/identity hygiene remainders (R5-M-7) and corrupt-row inconsistency
- A pid with many `:` makes the `sys:` id exceed 250 characters (`commands.ts:50`), so the step becomes unretryable. `JSON.stringify(args.context)` still throws on BigInt or cycles (`instance.ts:187`). The canonical `1.0.0` supply-chain version never resolves (`process-runtime-deps.ts:64`), so `expectedHops`' `1.0.0` branch is dead. Definition drift is reported on GET but never enforced at dispatch.
- The sweeper lands corrupt rows FAILED (`sweeper.ts:130`), while the claim path lands the same corruption CANCELLED (`dispatch-claim.ts:84`). A FAILED corrupt row halts the step (`stepStateLeg`) and is a malformed retry source, so only an explicit `retryOf` to another FAILED row recovers it. Land CANCELLED in both.

### R6-M-10. Postgres-only paths that were not exercised
`repository.ts:397,417` use raw SQL `FROM "executionJournalEntry"`, while the ORM model is `ExecutionJournalEntry` (`:26`); if the physical table is the capitalized form the sweeper throws every tick and nothing is ever re-driven. `createAsc` (`repository.ts:92`) orders by string compare of `createdAt`; variable-precision timestamptz text would misorder newest-FAILED and latest-terminal derivation. Both need an integration test on real Postgres.

## Nits
- Jitter can be negative (`checks.ts:241-244`): `a ^ (attempt * 0x9e3779b1)` is signed 32-bit; 4 of 8 attempts sampled negative, so `deferMs` can drop below 5 s (bounded by the 30 s tick). Use `>>> 0`.
- `endBounded` (`background-lock.ts:17-24`) races `client.end()` against a `Timeout` object, not a promise; measured 0 ms, so it never waits. Harmless now, but the "bound" is cosmetic and the old session may still hold the lock when the standby probes. Behind a transaction pooler the `pg_locks` probe reports "lost" on every tick; require a direct or session connection.
- A halted instance reads ACTIVE inside `executeClaimed` because the claimed row is RUNNING (`instance-project.ts:105-112`). Retry works because of that; any stray PENDING row (R6-H-2) also hides a FAILED status from ops.
- `check.matchedWallet` and `check` are not frozen; `executedWallet` is read after the executor ran (`dispatch-exec.ts:237`).
- `initiatorBoundExpectedActor` has no live importer (`process-runtime-deps.ts:28` re-exports only); delete it. `incrementEffectAttempt` has no kernel call site; delete the dead option.
- Seams receive `deps.instances` and the unfrozen `deps.shipment` object (`dispatch-exec.ts:83-87`); the freeze is shape-only, so seams must stay trusted code.
- `HOPS_MAX` is 51 while `resolveStartVersion` allows 50.
- `idempotencyKey` is `pid:stepId` (constant per step): if forwarded unchanged, a retry after a proven non-effect returns the first failed result.

## Fix status (R5 items)
| Item | Status |
|---|---|
| H-1 ops actor namespace | FIXED (route actor parses and dispatches; executor ran) |
| H-2 retry chain-walk | kernel FIXED, route BYPASSED (R6-H-1); system roots regressed (R6-M-3) |
| H-3 gate teeth | PARTIAL: ownership first, dedup before gate, deterministic legs real; `any` pockets (R6-H-2) |
| H-4 seams see executed command | FIXED (`checks-legs.ts:214`) |
| H-5 orphan single-flight | PARTIAL: in-process registry real; key dead (R6-H-4); grace (R6-M-5) |
| H-6 role-bound actors | PARTIAL: four roles real; offer and start (R6-H-3) |
| M-1 retry attribution | PARTIAL: annotations and per-hop column checks real; system roots (R6-M-3) |
| M-2 occurrence per retryOf | BYPASSED (R6-H-1) |
| M-3 CHECK_ERROR_MAX to CANCELLED | FIXED |
| M-4 money defer cap | DEAD CODE (R6-M-1) |
| M-5 markEffectBound | PARTIAL (R6-M-1) |
| M-6 runner lock | PARTIAL: pg_locks probe and halt flag real; bounded end cosmetic |
| M-7 sc: reservation and pid regex | PARTIAL (R6-M-9) |
| M-8 deep freeze | FIXED, cycle-safe; residuals are scope (nits) |
| M-9 claim parses stored first | FIXED |
| M-10 isMoneyRow point lookup | FIXED (integration unverified, R6-M-10) |
| M-11 truncated on GET | FIXED |
| M-12 label-aware hex | REGRESSED (R6-M-6) |

## Answers to the re-attack list
1. **resolveRetrySource.** A forged `retryOf` cannot cross instances (pid is a column check at every hop) or workflow versions (one version per instance); the real gap is code drift under an unchanged version string (unenforced). Kind is consistent per hop (row column versus payload), and the root must be a non-system FAILED row, but nothing ties the root to the newest failure, so an older FAILED row can be named. Only operators can seed hops, but the route always links to the newest FAILED row, so depth grows by one per failed retry and `hops > 8` allows nine rows; moot until R6-H-1 is fixed, then use root-pointing. The implicit `lastFailed` is deterministic only if `createdAt` orders correctly (R6-M-10); history truncation denies earlier, so the window is never partial there.
2. **preInsertAuthorize.** Differential codes exist for authenticated callers: `INSTANCE_NOT_FOUND` versus anything else exposes pid existence; `STEP_LOCKED` versus `ACTOR_MISMATCH` exposes plan and hop existence (R6-M-2); `STEP_NOT_FOUND` appears only for steps the role map leaves `any`. Pre-insert denials write no row, so a caller denied `STEP_IN_FLIGHT` can reuse the commandId; only post-insert CANCELLED rows replay as DENIED forever, which R6-M-2 makes reachable from an infra blip. Divergence is permissive-only (the post-claim instance read is masked by its own RUNNING row).
3. **Orphans.** Multi-replica blind spot is documented in `orphans.ts` and covered only by unverified domain dedup (R6-H-4). Non-money steps are not marked (R6-M-5). A synchronous executor throw lands in the same try/catch, so the mark clears on any non-timeout outcome and no defer sticks. Re-marking is bounded by the 5-attempt cap, but each cycle re-stamps from entry.
4. **roleBoundExpectedActor.** One plan read per command (R6-M-8). Payload `hopIndex` wins over `step.config` (R6-M-7); the adapter closes the spend path. Zero-wallet and foreign-chain callers get an unmatchable expected ref or a no-wallet match that money steps refuse; chain id is mandatory in config (`config/env/process-runtime.ts:49-53`), so the unpinned case needs a deps bug.
5. **markEffectBound.** `effectAttempts` is dropped on terminal writes (intended) and preserved across requeues (verified in both stores). A forged-caller probe does leave a trace: it overwrites `lastError` and pulls `scheduledAtMs` to now (`dispatch-claim.ts:97-105`), reachable only from internal `resumeCommand`. `COMMAND_ROW_MISMATCH` CANCELLED is correctly not a retry source; the sweeper's FAILED variant is not (R6-M-9).
6. **Composition.** Two PENDING siblings serialize on claim; the loser gets `STEP_ALREADY_DONE` or `STEP_FAILED`, fences are per attempt, so no stale overwrite. Cancel returns before the sibling and orphan legs (`checks.ts:127-148`), so only a policy REQUIRE_APPROVAL can defer it.
7. **Split code.** Order is deny/defer, then cancel short-circuit, then executor and volatile guard, then cap. `incrementEffectAttempt` has no caller. `initiatorBoundExpectedActor` has no live importer. The runner lock key is unchanged (`0x245_001`).
8. **isMoneyRow.** The init lookup is a point read by commandId, so it still sees the init row after the window drops it. The `instances.get` fallback is the bounded 5,000-row read, reached only for init-less rows.
9. **Retry double-dispatch.** Concurrent retries on one target replay correctly. On different failed rows the same occurrence yields the same id, but the stored payload differs, so the answer is `REPLAY_MISMATCH` rather than a wrong-target replay (R6-H-1).
10. **Freeze aliasing.** In-memory stores hand out shallow copies, so nested payload values and the init `context`/`initiator` are frozen in place (and the caller's `args.context`); Postgres re-parses each read. No store path mutates a nested payload. `sharedDeps` is shape-frozen only; `deps.shipment` and `deps.instances` stay live for seams. `matchedWallet` is mutable but read once by the adapter before any await.
