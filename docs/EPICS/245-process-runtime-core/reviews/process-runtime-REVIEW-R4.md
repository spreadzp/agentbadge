# Re-Review Findings — process-runtime (EPIC-245) round 4
## Scope
Prefix `pr/` = `src/server/lib/process-runtime/`. Read in full: `pr/{types,commands,locks,checks,checks-legs,checks-actors,ports,ports-checks,text,dispatch,dispatch-exec,dispatch-outcome,dispatch-replay,sweeper,sweeper-legs,instance,instance-project,executors,workflow-validation,index}.ts`, `pr/workflows/{registry,supply-chain.v1,index}.ts`, `pr/steps/{wait,timeout,notify,gate,index}.ts`, `pr/adapters/{supply-chain,sc-state,sc-payloads}.ts`, `src/server/wiring/{background,process-runtime-deps}.ts`, `src/server/routes/ops/process.ts`, `src/config/env/process-runtime.ts`, `packages/database/src/repositories/process-journal-{store,repository}.ts`, and the R3 review. Not provided, so unverified: the econ-ledger domain (`settleHop`, `shipmentState`, event `actor` semantics, hop locks), `capabilityGate`/`operatorAuth`, `getConfig` boot behaviour, the DB schema/indexes, and any caller of `startProcess`/`dispatch`. A string check (`Number()`, the CRED regex, null-prototype `__proto__`) was run locally to confirm three claims below.

## Verdict
**REQUEST CHANGES.** Not all round-3 Highs are closed, and the fixes exposed four new Highs. No new Critical.

Round-3 Highs: R3-H-1 is FIXED at step level (instance-level `halted` is still masked). R3-H-4 is FIXED (wallet binding, chain pin, additive money prefixes, attribution) with caveats. R3-H-2, R3-H-3 and R3-H-5 are PARTIAL: the caps, seams and fail-closed windows are real, but each leaves a live residual (orphan overlap, row-flood freeze, seams with no wiring).

New in this round:
- **R4-H-1** Operator recovery of a FAILED or NEEDS_RECONCILE money step cannot work. The new `RetryStep` route runs with a SYSTEM actor, so no wallet is matched and the adapter rejects it. The cap fix made these terminal states easier to reach.
- **R4-H-2** Any authenticated caller can append denied rows to any existing pid before ownership is checked. About 2,001 rows permanently freeze that process (`HISTORY_TRUNCATED`, with no recovery path), and every call re-reads the full row set.
- **R4-H-3** Step-level single-flight does not exist. A timed-out money call is orphaned while a new command, a RetryStep, another replica, or a second pid on the same shipment can run the same effect. Only reconcile-first and the unseen domain lock cover it.
- **R4-H-4** `boundShipmentId` falls back to the caller's payload when the instance has no `context.shipmentId`. `authorizeStart` receives no pid, so the one-instance-per-shipment binding cannot be enforced through the required seam.

Most of this is conditional on code that is not wired yet. Production wiring is `authenticateActor = deny-all`, no `startProcess` caller, and no `GatePort`. Do not point the supply-chain executor at live funds until R4-H-1 and R4-H-3 are closed and the start and auth seams have real implementations.

## Critical
None confirmed.

## High

### R4-H-1. FAILED and NEEDS_RECONCILE money steps are unrecoverable: RetryStep cannot satisfy the adapter (R3-M-2 "fix" is non-functional)
Evidence:
- `checks.ts:56-87`: the ownership leg runs only for `!sys && !isCancel`. A `RetryStep` is a system kind with the ops SYSTEM actor (`ops/process.ts:46-51,230-238`), so `matchedWallet` stays undefined.
- `supply-chain.ts:100-106` + `sc-state.ts:229-236`: `evmAddressOf` returns `ctx.matchedWallet` only, so every supply-chain step returns `REJECTED SC_ACTOR_UNRESOLVED` before it reads the payload. The route also sends `payload: {}`, which every adapter schema would reject anyway. `fail()` journals CANCELLED (`dispatch-outcome.ts:75-94`).
- `checks.ts:228-233`: every non-RetryStep kind on a FAILED step is denied `STEP_FAILED`. So the initiator cannot re-send either.
- Terminal money states are now easy to reach: pre-exec cap (`dispatch-exec.ts:223-229`), `moneyRetry` at cap (`dispatch-outcome.ts:134-140`), sweeper leg 2 (`sweeper.ts:161-179`), any non-`ShipmentOrderError` exception becomes `FAILED SC_DOMAIN_ERROR` (`supply-chain.ts:276`), and a ledger event with a missing `actor` throws a `TypeError` inside `reconciled` (see R4-M-8).
Impact: one transient RPC error, a 2.5 minute ledger outage (R4-M-1), or a bad ledger row ends the step for good. The only exit is `CancelProcess`, which does not reverse any money already moved. The "operator path" in the route doc ("ACTIVE-or-FAILED instance") is untestable against the real adapter.
Fix: give RetryStep a defined authority model. Either carry the original actor's matched wallet from the FAILED row's stored command, or add an operator-authorized "reconcile-and-resume" kind that re-derives the actor from the journalled command and never takes a wallet from the caller. Record the operator identity. Add an end-to-end test: FAILED settle, then retry, then DONE via reconcile.

### R4-H-2. Post-auth, pre-ownership row append lets any authenticated caller permanently freeze a process (R3-H-3 residual)
Evidence:
- `dispatch.ts:143-180`: `authenticateActor` and an existence-only `instances.get` run, then `journal.insert`. Ownership, instance status, step state and kind are all checked AFTER the insert (`checks.ts:64-141`), and every denial writes a CANCELLED row (`dispatch-outcome.ts:75-94`). Nothing caps rows per pid or per actor. A cancelled or completed pid still accepts inserts.
- `checks.ts:198-206`: more than `PROCESS_HISTORY_CAP` (2,000) rows denies every non-cancel command `HISTORY_TRUNCATED`, including `RetryStep` and sweeper resumes of legitimately PENDING rows (journalled CANCELLED, effect never reconciled).
- No pruning, archival or recovery path exists. Only `CancelProcess`, which the initiator alone can send.
- Read amplification: `listByInstance` loads every row for the pid, sorts in JS, then slices (`repository.ts:324-332`). It runs at least twice per dispatch (`dispatch.ts:161`, `dispatch-exec.ts:63`), plus a registry re-validate of up to 256 steps (R4-M-9). A 100k-row flood makes every call to that pid heavy.
Exploit: an authenticated non-party who knows a pid (guessable for `sc:<shipmentId>`) sends about 2,001 well-formed commands with fresh uuids. The victim's money steps never run again, and in-flight PENDING retries cancel.
Fix: authorize before insert for non-owners (ownership is cheap and the instance is already loaded), or do not journal pre-ownership denials and return DENIED directly. Add a per-pid non-DONE row cap with a separate rate limit, make the history read DB-side (`ORDER BY createdAt DESC LIMIT`), and give the operator a compaction or reset path.

### R4-H-3. No step-level single-flight: orphaned domain calls overlap retries, new commands, other replicas and other pids (R3-H-2 residual)
Evidence:
- `dispatch-exec.ts:249-276`: `Promise.race` cannot cancel the domain call. A money timeout requeues the row `+1s` (`dispatch-outcome.ts:144-153`) while the orphan may still be committing. The abort checks (`supply-chain.ts:107,126,151,173,219,251`) fire only before the call.
- Step state is derived from DONE/FAILED rows only (`checks.ts:215-224`). A sibling PENDING/RUNNING row for the same step, another commandId, a RetryStep, or a second instance on the same shipment is not detected. The process lock is in-memory per pid (`locks.ts:19-75`), so it is blind across replicas and across pids.
- `settleHop` and `handoffHop` get no idempotency key. The reconcile read (`sc-state.ts:64-80`) is outside any hop lock. Default `PROCESS_RUNTIME_SINGLE_RUNNER` is off (`process-runtime.ts:67`), and the flag guards only the sweeper (`background.ts:178-195`), not the request path.
- The earlier assumption "fencing plus claim CAS make multi-replica safe" holds per commandId, not per step.
Impact: a double settle or double handoff is possible if the unseen domain re-check inside `withHopLock` is not a hard guard. The fix since R3 closed only the retry cap and the committed-but-unread cases.
Fix: pass a deterministic idempotency key (`pid:stepId`) into the domain and chain executor. Before executing a money step, deny or defer while any non-terminal sibling row for that step exists with a different commandId. Do the reconcile read inside the domain hop lock. Do not requeue a timed-out money call until the orphan settles or its key is proven unused.

### R4-H-4. Shipment binding fails open for unbound instances; pid is never tied to the shipment (R3-H-5 / R2-H-3 residual)
Evidence:
- `sc-state.ts:89-98`: `id = bound ?? payloadId`. Only "neither" yields `SC_SHIPMENT_UNBOUND`. The file header (`sc-state.ts:5-6,82-84`) says a process without the binding cannot run supply-chain steps. The code lets each command name its own shipment when `context.shipmentId` is absent.
- `instance.ts:75-80,216-221`: `authorizeStart` receives `{initiator, workflowId, version, context}` and no pid. It cannot enforce `pid === sc:<context.shipmentId>`. `startProcess` accepts any pid in the regex for any workflow (`instance.ts:228-239`), so `sc:` is not reserved and `proc:` pids can carry shipments. Nothing makes a second pid on the same shipment fail.
- The adapter pays the plan's receiver and amount from the ledger and acts as the matched wallet. Whether the domain refuses a non-client payer is unseen.
Exploit (conditional on the domain): an instance started with no `shipmentId` context addresses a different shipment per command. Two pids drive one shipment with independent locks (R4-H-3). A caller squats `sc:<victimShipment>` before the victim starts.
Fix: reject `supply-chain.*` execution when the instance context lacks a string `shipmentId`. Pass the pid into `authorizeStart`, and enforce `sc:` ownership inside `startProcess` for the supply-chain workflow (derive the pid from the context instead of trusting the caller).

## Medium

### R4-M-1. Money attempt budget is shared with infra deferrals and lease recovery
`attempt` is incremented by CHECK_ERROR requeues (`dispatch-exec.ts:130-134`), every DEFERRED outcome (`dispatch-outcome.ts:246-252`), and sweeper lease recovery (`sweeper.ts:183-187`), as well as real executor attempts. The pre-exec guard fires `attempt > 5` (`dispatch-exec.ts:223`). Five `readState` failures (`sc-state.ts:284-294`, 30 s each, about 2.5 minutes of ledger outage) or five stale-lease bails (`LEASE_STALE_PREEXEC`, `dispatch-exec.ts:235-243`) therefore land `FAILED NEEDS_RECONCILE` with the domain never called. Combined with R4-H-1 it is permanent. The guard runs after the volatile guard and after ownership, so it leaks only to a verified owner. Use a separate `effectAttempts` counter, or count only executor starts that reached the domain call.

### R4-M-2. Ops retry route: id is not deterministic, no operator identity, no precondition, gate unverified
- `ops/process.ts:229-231` builds the commandId from `Date.now()`. Two requests in different milliseconds are two commands, so a double click runs the step twice (the doc says "dedup'd per request").
- The SYSTEM actor is the constant `ops-retry` (`ops/process.ts:46-51`). The journal never records which operator acted.
- RetryStep needs no FAILED precondition (`checks.ts:228-246`). On a non-FAILED `system.*` step it simply runs the executor.
- `capabilityGate()` takes no argument on both the read and the mutating route (`ops/process.ts:103,202`). I cannot confirm a distinct write capability.
- The GET route resolves with `getDefinition` rather than `resolveRuntimeWorkflow` (`ops/process.ts:114-117`). A per-hop (`1.0.0-hN`) def that has not been lazily registered reads as `definitionMissing` with `currentSteps: []`, and a COMPLETED instance reads ACTIVE.

### R4-M-3. Runner lock: no re-acquire, no query timeout, in-flight tick keeps draining after loss, default off
`background.ts:66-113`: the `SELECT 1` probe has no `query_timeout` or TCP keepalive, so a half-open connection never errors and the loss is never detected. There is no re-acquire: after `onLost` the sweeper stays stopped, and a replica that failed the first try never retries (`:184-192`). `stopProcessSweeper` awaits the in-flight tick (`sweeper.ts:239-255`) instead of aborting it, so a replica keeps claiming and executing for up to a tick after loss. Dual-runner overlap is bounded only by claim CAS (per row, not per step, R4-H-3). The error handler is attached after the query, and the pooler/URL caveat from R3-M-3 stands. `PROCESS_RUNTIME_SINGLE_RUNNER` is opt-in.

### R4-M-4. `resumeCommand` and `executeClaimed` still trust the passed command (R3-M-9 not fixed)
`dispatch-exec.ts:79-85` compares only pid, step and kind against the claimed row, never the payload or actor. `resumeCommand` is exported from the barrel (`dispatch.ts:251-256`). A caller that imports it with a forged `actorRef` and the commandId of a PENDING row bypasses `authenticateActor`. Add `commandMatchesRow(claimed, command)` after the claim. A mismatch there also leaves the row RUNNING under our lease with no release.

### R4-M-5. Policy, consent and delegation seams still receive the full `DispatchDeps`
`dispatch-exec.ts:110` passes `deps as unknown as Record<string, unknown>` into the check series, and `checks.ts:49` / `checks-legs.ts:129-146` hand it to `DelegationPort`, `ConsentPort` and `PolicyPort`. That includes the journal and the auth seam. Only executors got the curated record. Pass `executorDeps` plus the kernel read-only ports.

### R4-M-6. Sanitizer: two leak shapes remain, two echoes unsanitized
Confirmed locally: `apikey=QWxh...==` is returned unchanged (the suffix replace needs a non-`=` last char) and `secret=abc=def` becomes `secret=abc=[redacted]` (`text.ts:39`). The 64-hex rule (`text.ts:40`) still rewrites tx and deliverable hashes in `lastError`, which hurts reconcile. The FAILED response echoes the raw `o.reasonCode` (`dispatch-outcome.ts:229`), DONE `result` is size-capped but unsanitized (`:196`), and `denied()` echoes an unbounded `String(raw.commandId)` (`dispatch.ts:121-124`). Basic, PEM and token-prefix classes are fixed.

### R4-M-7. `system.wait` and `system.timeout` still fall back to caller payload when `config` is absent
`wait.ts:34-35` and `timeout.ts:40-41`. `validateRuntimeWorkflow` checks only `allowedKinds` (`workflow-validation.ts:54-69`), not that a wait step has `until` or a timeout step has `deadline`. The domain kind `CompleteStep` may drive `system.*` steps (the stepType binding is one-way, `checks.ts:160-169`), so the initiator can skip a cooling-off wait by sending a past `until`. No shipped workflow uses these steps yet.

### R4-M-8. Reconcile attribution is only as good as the unseen ledger `actor` field
`sc-state.ts:159-162` does `e.actor.toLowerCase()`. A committed event with a missing `actor` (older ledgers) throws inside the adapter's `try`, which returns `FAILED SC_DOMAIN_ERROR`. That is terminal and unrecoverable (R4-H-1). An empty actor reads as foreign (`REJECTED SC_EFFECT_FOREIGN`), also permanent. A foreign commit is never claimed, so this is fail-closed, but check the ledger's actor semantics: if `pay`/`handoff` events record an executor or ops signer rather than the payer wallet, a crash-after-commit retry can never reach DONE. Casing is handled (both sides lowercased). `reconciled(offer)` still does not compare the committed plan or hop count to the payload or `expectedHops`, so a plan created outside the runtime by the same client reconciles to DONE. Guard the missing field and map it to a retry or REJECTED.

### R4-M-9. Windows, projection and status honesty
- `HISTORY_READ_LIMIT` 5,000 (`instance.ts:102`) is only safe because `PROCESS_HISTORY_CAP`+1 is smaller (`checks.ts:198`). The ordering is not asserted. Beyond 5,000 rows the cancel or COMPLETED rows fall out of `getProcess` and the instance reads ACTIVE with stale `currentSteps`. `ProcessView` has no `truncated` flag, so the ops GET misreports.
- Instance `halted` requires no PENDING/RUNNING row anywhere (`instance-project.ts:96-100`). The command's own claimed row, or any unrelated PENDING row, keeps the status ACTIVE. So `INSTANCE_NOT_ACTIVE` for FAILED is still unreachable from dispatch and an independent branch keeps running. Step-level gating is correct.
- `resolveRuntimeWorkflow` re-builds, re-validates and double-canonicalizes a def of up to 256 steps on every call (`workflows/supply-chain.v1.ts:117-123`, `process-runtime-deps.ts:54-69`). Memoize.

### R4-M-10. Start path: no runtime validation, kernel fails open on missing chain, readiness gaps
- `startProcess` types `initiator` but never runs `ActorRefSchema` on it, bounds `context`, or checks `context.shipmentId`. An oversize payload throws `JournalStoreError` out of the function (`instance.ts:240-254`). `getProcess` casts the init payload without validating `initiator` (`:134`).
- `runtimeChainId` is optional in `DispatchDeps` (`dispatch.ts:62`) and `walletRefsOf` unpins when undefined (`checks-actors.ts:32-40`). The env loader enforces it at boot, but a different caller of the kernel can still omit it. `Number()` accepts `"0x1"` and `"1e3"` (confirmed), and nothing ties the id to the chain the executor actually uses (`process-runtime.ts:49-62`).
- Prod wiring has no `GatePort` (`process-runtime-deps.ts:94-96`), so every supply-chain instance stalls at `gate-i` (GATE_PROVIDER_UNCONFIGURED defers 200 times, about 3.3 h, then FAILED, `gate.ts:48-60`). No `authorizeStart`/`startProcess` caller exists in the reviewed code, and `authenticateActor` is deny-all.
- The initiator-bound lookup (`process-runtime-deps.ts:30-36`) makes the initiator the actor for every step, including `accept` and `verify` that belong to counterparties. If the domain does not check the actor against the plan, the initiator attests for others.

### R4-M-11. Lock-queue starvation unchanged (R3-M-6 residual)
`isProcessLocked` still counts queued waiters (`locks.ts:35`), so a queue of commands for one pid makes the sweeper skip that pid's recovery rows (`sweeper.ts:94,151`). Check-phase seams still have no timeout. The stale-lease bail (`dispatch-exec.ts:235`) is new and good.

## Nits / Suggestions
- `ProcessInstance.initiator` is optional in the type while the init payload requires it. Old init rows read fail-closed (`none`).
- `CHECK_ERROR_MAX_ATTEMPTS` and unconfigured executors still end FAILED with no effect started (`dispatch-exec.ts:118-124`).
- Three `canonicalJson` copies remain (registry, package store, `dispatch-replay.ts` `sortKeys`). Extract one.
- `h007` and `h7` are two instance versions for one def (`process-runtime-deps.ts:59-62`). Normalize at start.
- `systemCommandId` encoding can exceed `SYS_COMMAND_ID_RE`'s 250 chars for pids full of `:`, making system commands impossible for that pid.
- `aborted()` returns FAILED (`sc-state.ts:275-279`); it is only reachable after `Promise.race` has already resolved to the timeout path, but REJECTED or DEFERRED would be safer.
- `InMemoryJournalStore` returns the stored payload by reference. A caller mutating `ctx.instance.context` edits the journal row. Dev only, since the volatile guard blocks money steps.
- `resumeCommand` and `claim` retry paths log nothing about the row left RUNNING on a row-identity mismatch.
- `txHash`, `policyRef` and the structures in `VerifyPayload` are caller-supplied and recorded as evidence without checking.
- The `rail` choice is caller-supplied (`sc-payloads.ts:78`). Confirm that is intended.
- Document that `commandId` is an idempotency-key contract (a retry with a new `issuedAt` is `REPLAY_MISMATCH`).

## Verified-fixes
- **R3-H-1 own-row masking: FIXED (step level).** `latestByStep` counts DONE and FAILED rows only (`checks.ts:215-219`). The own RUNNING row, PENDING rows and CANCELLED denial rows cannot mask FAILED. DONE-then-FAILED reads resolved (`doneSteps` wins, then `STEP_ALREADY_DONE`). Instance-level `halted` is still masked (R4-M-9). `RetryStep` is correctly exempt, but see R4-H-1.
- **R3-H-2 money retry cap: PARTIAL.** FIXED: `MONEY_ATTEMPT_MAX=5` at the pre-exec guard (`dispatch-exec.ts:223`) and in `moneyRetry` (`dispatch-outcome.ts:134`), `moneyRetry` uses the injected clock, abort is re-checked before every domain call, ledger read errors map to DEFERRED (`sc-state.ts:284-294`). OPEN: orphan overlap, no idempotency key, reconcile read outside the hop lock (R4-H-3), attempt budget shared with deferrals (R4-M-1).
- **R3-H-3 bounded history: PARTIAL.** FIXED: newest-N tail in both stores (`repository.ts:327-332`, `store.ts:491-494`), `CAP+1` read with `HISTORY_TRUNCATED` (`checks.ts:198-206`), init point lookup (`instance.ts:127-130`), pre-insert existence proof (`dispatch.ts:161`, `:215`). OPEN: row flood freeze and read amplification (R4-H-2), no truncated flag (R4-M-9).
- **R3-H-4 wallet binding: FIXED, with caveats.** `evmAddressOf` is matched-wallet only (`sc-state.ts:229-236`). The `any` verdict on a money step requires a chain-pinned wallet from the authenticated actor, taken as the first one when several exist (`checks-actors.ts:146-160`). `allowUnconstrainedActor` with no lookup leaves `matchedWallet` undefined, so the adapter rejects (fail-closed). Money prefixes are additive in all three places. Chain id is mandatory at boot; reconcile now compares actors (`sc-state.ts:152-208`) but depends on ledger semantics (R4-M-8).
- **R3-H-5 required seams: PARTIAL (types FIXED, wiring absent).** `authorizeStart`, `resolveStartVersion` and `authenticateActor` are required types. `authenticateActor` output is re-validated by `ActorRefSchema` (`dispatch.ts:143-152`). `authorizeStart` is sync; an async implementation returns a Promise whose `.ok` is undefined, so `startProcess` rejects (fail-closed). The resolved version is re-validated by `resolveWorkflow` existence. No real implementation of any seam is wired, and the pid and shipment bindings are not enforced (R4-H-4).
- **R3-M-1 pid regex: FIXED** (`ops/process.ts:106,206`).
- **R3-M-2 operator path: PARTIAL** (route added; cannot succeed for supply-chain steps, R4-H-1, R4-M-2).
- **R3-M-3 runner lock: PARTIAL** (probe and `onLost` exist; no re-acquire, no timeouts, R4-M-3).
- **R3-M-4 attribution: PARTIAL** (actor is compared; the ledger actor field is unverified, R4-M-8).
- **R3-M-5 reschedule landing: FIXED** (`repository.ts:255-264` binds status, null lease, scheduledAt and attempt).
- **R3-M-6 unbounded checks and lease: PARTIAL** (stale-lease bail added; no seam timeout, waiters still count as locked, R4-M-11).
- **R3-M-7 allowedKinds: FIXED for kinds** (fail-closed on malformed, registration check, per-step `["CompleteStep"]`, `supply-chain.v1.ts:49-52`). Wait and timeout fallbacks remain (R4-M-7).
- **R3-M-8 sanitizer: PARTIAL** (R4-M-6).
- **R3-M-9 exported internals and deps: PARTIAL** (executors get a curated record with kernel fields last; seams do not, `executeClaimed` does not verify payload, R4-M-4 and R4-M-5). `replay`, `denied`, `applyOutcome` and `makeLeaseHelpers` are not in the barrel.
- **R3 nits:** `ensureSupplyChainWorkflow` returns the frozen copy and its `RangeError` is caught: FIXED. Gate unconfigured defers instead of failing: FIXED. `isMoneyRow` errs true: FIXED. `canonicalJson` null-prototype safe (confirmed locally): FIXED.

## Verified-good
- **Terminal-only latest-by-step (Q1).** A never-claimed PENDING row cannot shadow DONE for dependency evaluation or `currentSteps` (only DONE counts, `checks.ts:207-209`, `instance-project.ts:78-110`). It does make the instance read ACTIVE rather than FAILED.
- **Money cap edges (Q2).** Yes, deferrals and CHECK_ERROR requeues burn the budget and can land NEEDS_RECONCILE without a domain call (R4-M-1). The cap check sits after the volatile guard and after identity and ownership, so which gate fired is visible only to a verified owner.
- **HISTORY_TRUNCATED (Q3).** Exactly at the cap passes (`> CAP` denies). Rows in other pids cannot starve the window (query is per pid). Same-pid flood can (R4-H-2). `getProcess` can compute status from a windowed view past 5,000 rows, masked by the earlier 2,001 denial.
- **Pre-insert proof (Q4).** `journalInstancePort` uses the same `getProcess` path. TOCTOU is safe because `executeClaimed` re-reads the instance under the lock after the claim and a cancel row then denies `INSTANCE_NOT_ACTIVE`. Cross-replica lock gap per R4-H-3.
- **Required seams (Q5).** `dispatchSystem` and `resumeCommand` skip authentication by design. `dispatchSystem` accepts only system kinds with the deterministic sys id and the SYSTEM actor type, and a SYSTEM actor has no wallet, so the supply-chain adapter denies it. `resumeCommand` can be misused (R4-M-4).
- **Executor deps (Q6).** `instances` is a read-only port and `resolveWorkflow` is read-only. Nothing writable reaches an executor through the kernel fields, and an `executorDeps` key cannot shadow them. `step`, `now`, `signal` are separate context fields. The leak is the seam path (R4-M-5).
- **Pid binding (Q7).** `PROCESS_INSTANCE_ID_RE` covers `sc:` and `proc:` ids. No namespace reservation exists, so squatting is possible (R4-H-4).
- **Actor casing (Q8).** Both sides are lowercased, so checksummed and lowercase compare equal. A foreign commit with a missing or empty actor is never claimed (it throws or rejects); it fails permanently, not unsafely.
- **Runner lock (Q9).** Fail-closed on connect failure and fast errors. There is no reconnect or re-acquire, a silent half-open drop is undetected, and the in-flight tick continues (R4-M-3).
- **RetryStep route (Q10).** Behind the feature gate, operator auth and a capability gate. It cannot resurrect a CANCELLED or COMPLETED instance (`checks.ts:108-115`). The commandId is not deterministic (R4-M-2) and it cannot recover money steps (R4-H-1).
- **Chain id (Q11).** Zero, negative and non-numeric values are rejected at boot. `runtimeChainId` reaches the checks (`dispatch-exec.ts:105`) and the executor context (`:266`).
- **Replay and lease helpers (Q12).** `replay` and `denied` are pure mappers, internal to the module family, and the recorded row decides the outcome. A replay needs an identical canonical command including the verified actor. Lease fence arguments are fixed at construction and the store CAS rejects a stale or foreign lease, so a stale lease cannot fence correctly.
- **Other:** the kind-to-stepType binding, reserved `sys:`/`init:` ids, exact init-row identity, strict payload schemas, hop pin in the definition, volatile-journal guard, registry freeze and `definitionDrift`, post-executor writes inside try/catch, and fenced `complete`/`reschedule` at every call site.
