# Re-Review Findings — process-runtime (EPIC-245) round 5
## Scope
Prefix `pr/` = `src/server/lib/process-runtime/`. Read in full: `pr/{types,commands,locks,checks,checks-legs,checks-actors,ports,ports-checks,ports-journal,text,dispatch,dispatch-claim,dispatch-exec,dispatch-outcome,dispatch-replay,sweeper,sweeper-legs,instance,instance-project,executors,workflow-validation,index}.ts`, `pr/workflows/{registry,supply-chain.v1}.ts`, `pr/steps/{wait,timeout,notify,gate}.ts`, `pr/adapters/{supply-chain,sc-state,sc-payloads,sc-reconcile}.ts`, `src/server/wiring/{background,process-runtime-deps}.ts`, `src/server/routes/ops/process.ts`, `src/config/env/process-runtime.ts`, `packages/database/src/repositories/process-journal-{store,repository}.ts`, and the R4 review. Not provided, so unverified: the econ-ledger domain (`settleHop`, `handoffHop`, `shipmentState`, `withHopLock`, event `actor` semantics), `capabilityGate`/`operatorAuth`, the DB schema/indexes, and any caller of `startProcess`/`dispatch` (grep finds none). Run locally: the `NAMESPACE_RE` regex against the route's operator ref, and `sanitizeEcho` against 15 credential shapes. The zod schemas were not executed because the sandbox has an older zod without `z.url`.

## Verdict
**REQUEST CHANGES.** Not all round-4 Highs are closed. R4-H-4 is closed at the executor. R4-H-1, R4-H-2 and R4-H-3 are not. The fixes also introduced three new Highs. No new Critical.

- **R4-H-1 (retry authority) is not fixed end to end.** The ops route builds a SYSTEM actor with a namespace (`"ops"`) that `ActorRefSchema` rejects, so `dispatchSystem` denies every retry before the journal (R5-H-1). If that is fixed, the kernel still resolves a second retry to the previous RetryStep envelope, which the adapter rejects (R5-H-2).
- **R4-H-2 (row flood) is closed only for `CancelProcess`.** The R4-H-4 change made every domain step an `any` verdict, which turns the pre-insert gate into a no-op for any wallet-bearing actor (R5-H-3).
- **R4-H-3 (single-flight) is partial.** The RUNNING-sibling gate is sound for the cases it can see. The orphan left by a money timeout is invisible to it, and `idempotencyKey` is set by the kernel but read by nothing (R5-H-5).
- **New:** policy, consent and delegation evaluate the RetryStep envelope instead of the command that runs (R5-H-4). The `any` model leaves the domain as the only authority on money steps, and `authorizeStart` does not authenticate the initiator (R5-H-6).

Most of this is conditional on code that is not wired. `authenticateActor` is deny-all, no `startProcess` caller exists, and no `GatePort` exists. Do not point the supply-chain executor at live funds until R5-H-1, R5-H-2, R5-H-3, R5-H-5 and R5-H-6 are closed.

## Critical
None confirmed.

## High

### R5-H-1. The operator retry route can never succeed: its actor fails `ActorRefSchema` (R4-H-1 "fix" is dead end to end)
Evidence:
- `ops/process.ts:49-55` adds the operator principal as `{ namespace: "ops", referenceType: "operator", ... }`.
- `types.ts:20-21,64`: `NAMESPACE_RE` requires at least one `:segment`. Checked locally: `"ops"` → false; `"runtime:process-ops"` → true.
- `dispatch.ts:222-229`: `dispatchSystem` runs `parseExecutionCommand(command)` first. The actor fails the schema, so it returns `denied(SYSTEM_KIND_EXTERNAL, "dispatchSystem accepts runtime system commands only")`. The route maps that to 422 (`ops/process.ts:258-259`).
- Nothing is journalled, and the message is misleading.

Impact: every operator retry is refused before the kernel runs. A FAILED or NEEDS_RECONCILE money step stays unrecoverable, as in R4-H-1. A route test with an injected fake `runtimeDeps` would not catch this.
Fix: use a valid namespace (`ops:operator`, which passes). Add an end-to-end route test through the real `dispatchSystem` and `ActorRefSchema`. Bound the principal to 512 characters.

### R5-H-2. A second retry resolves to the previous RetryStep envelope, so a failed retry is permanently unrecoverable for domain steps
Evidence:
- `checks-actors.ts:221-235`: `lastFailed` is the newest FAILED row for the step, with no kind filter.
- After the first retry R1 fails (`NEEDS_RECONCILE` after 5 effect attempts, or `SC_DOMAIN_ERROR`), R1's own row is the newest FAILED row. Its payload is the RetryStep envelope: a SYSTEM actor with `{retryOf}` (`dispatch.ts:240-246`, payload = command).
- `parseExecutionCommand` accepts it. `isSystemKind(original.kind)` is true, so the leg returns `executeAs: original` (the RetryStep command) with no `matchedWallet`.
- `dispatch-exec.ts:251` passes it to the adapter. `evmAddressOf` finds no wallet, so the result is `REJECTED SC_ACTOR_UNRESOLVED`, which lands CANCELLED.
- The step stays FAILED and R1 stays the newest FAILED row, so every later retry hits the same path.

Impact: only one operator retry works per step. The case that needs a second retry (retry hits the cap again, or the ledger is still down) is exactly the one that cannot recover.
Fix: select the source as the newest FAILED row whose kind is not a system kind, or follow `retryOf` back to the originating domain row. Verify that the source row's `commandId`, `processInstanceId`, `stepId` and `kind` match both the columns and the retry target. Add a test: FAILED, retry FAILED, retry DONE.

### R5-H-3. The pre-insert gate is a no-op for domain steps, so the R4-H-2 row flood is open again
Evidence:
- `process-runtime-deps.ts:37-52`: every non-cancel command gets `{kind:"any"}`.
- `checks-actors.ts:151-166`: `any` returns `{}` for non-money steps and a wallet match for money steps. It never denies a wallet-bearing actor.
- `dispatch-replay.ts:161-171` therefore admits any authenticated, wallet-bearing caller for any pid and any stepId, including nonexistent steps. `gateStep` is undefined for those and ownership still returns `{}`.
- Each admitted command is inserted. `STEP_NOT_FOUND`, `STEP_NOT_EXECUTABLE`, `KIND_NOT_ALLOWED`, `DEPS_UNSATISFIED`, `STEP_FAILED`, `INSTANCE_NOT_ACTIVE` and similar land a CANCELLED row (`dispatch-outcome.ts:90-109`).
- About 2,001 rows hit `HISTORY_TRUNCATED` (`checks.ts:205-213`). That denies every non-cancel command, including `RetryStep` and sweeper resumes of legitimately PENDING rows. Past 5,000 rows the window rolls and `getProcess` misreads status (R4-M-9).

What is fixed: the DB-side newest-N window (`repository.ts:338-342`) removes the read amplification. `CancelProcess` is initiator-gated pre-insert.
Impact: any wallet holder can freeze any live pid, and the initiator's only recovery is `CancelProcess`. The row cap, rate limit and denial-without-row remedies from R4 were not applied.
Fix:
- Deny cheap deterministic refusals pre-insert without a row. The instance is already loaded, so check step existence, step state, `currentSteps`, `allowedKinds` and instance status there.
- Add a per-pid cap on CANCELLED denial rows, and a per-actor rate limit.
- Make step-state derivation DB-side (latest terminal row per step) so it does not depend on a row-count window.
- Give operators a compaction path.

### R5-H-4. Policy, consent and delegation evaluate the RetryStep envelope, not the command that runs
Evidence:
- `checks.ts:295` calls `finish(command, ..., executeAs)`.
- `checks-legs.ts:195-211` passes `command` (the SYSTEM RetryStep marker) to `delegation.check`, `consent.check` and `policy.evaluate`.
- `executeAs` only reaches the executor (`dispatch-exec.ts:251`).

Impact: a policy that keys on actor, amount or step input sees `type: SYSTEM` and `{retryOf}`. A rule that denied or gated the original actor can pass on retry, and the retried command carries the original actor's wallet and payload. The seams are unbuilt (EPIC-246/249), so this is a latent bypass that ships with the seam.
Fix: evaluate the three seams on `executeAs ?? command`. Pass the retry envelope as separate context.

### R5-H-5. Single-flight does not cover the orphan left by a money timeout, and the idempotency key is dead (R4-H-3 residual)
Evidence:
- `dispatch-exec.ts:246-273`: `Promise.race` times out and aborts the signal, but cannot cancel the domain call.
- `dispatch-outcome.ts:143-193`: a money timeout requeues the SAME row at +1 s as PENDING.
- The sibling gate (`checks.ts:228-249`) counts only other commandIds in RUNNING state and excludes the row's own commandId. The orphan belongs to this row, so the gate cannot see it. The re-claim runs 1 s later, reads the ledger (outside any hop lock), finds no commit yet and calls the domain again.
- `idempotencyKey` is set at `dispatch-exec.ts:263`, declared in `ports.ts:59`, and read nowhere (grep). `settleHop` and `handoffHop` take no key (`supply-chain.ts:174-230`).

What is sound: the claim-before-check ordering guarantees that, of two concurrent claims on one step, at least one sees the other RUNNING (verified in the Verified-good section).
Impact: a double settle or handoff is possible if the unseen domain hop lock is process-local or its re-check is not a hard guard. With multiple replicas the domain's in-memory lock does not help.
Fix:
- Keep an in-process registry of orphaned executor promises per `pid:stepId`, and defer new attempts until the orphan settles or a bounded grace passes.
- Forward a key into the domain and chain call (a UUID if it goes to Circle).
- Do the reconcile read under the hop lock.
- If the key is constant per step, retries after a proven non-effect (post-reconcile) must be able to mint a new epoch (`pid:stepId:n`). Otherwise the external system returns the original failed result.

### R5-H-6. Under `any` the kernel enforces no step authority, and `authorizeStart` does not authenticate the initiator (R4-H-4 residual; conditional on domain and wiring)
Evidence:
- With `any` on every domain step, the only kernel check on money steps is "has a chain-pinned wallet", taking `[0]` of the actor's wallets (`checks-actors.ts:155-163`). That wallet is not tied to any party of the shipment.
- Whoever sends the first `CompleteStep` on `offer` becomes the shipment client through `createShipment({client: actor})`. Every later step is attributed to the wallet that wrote the ledger event (`sc-reconcile.ts:59-62`), so a wrong first actor makes the right actor's later commands `REJECTED SC_EFFECT_FOREIGN`.
- `process-runtime-deps.ts:158-179` checks only `pid === sc:<context.shipmentId>`. The comment says the initiator must carry a deployment-chain wallet, and the code does not check it. It also does not compare the initiator to an authenticated caller.
- A caller can therefore start `sc:<victimShipment>` first, set `hopCount` (which pins `expectedHops`) and become the sole cancel authority.
- A later honest start returns `REPLAY_MISMATCH`, because the recorded init payload includes the initiator (`instance.ts:242-256`).

Whether a wrong actor can accept, handoff, settle or verify depends on whether the unseen domain enforces actor equals plan party. The kernel adds nothing.
Fix:
- Bind step ownership per role from the ledger plan (client for offer and settle, receiver for accept and handoff, the verifier for verify), as the deferred 244 model intends, or document and test that the domain guards do this.
- Make `authorizeStart` require the initiator to equal the authenticated caller and to carry a chain wallet.
- Reserve the `sc:` namespace for the supply-chain workflow. `authorizeStart` returns ok for any pid on other workflows.

## Medium

### R5-M-1. The retry source is implicit and unaudited
- `retryOf` is route-asserted payload and is never compared with the row the kernel picks (`checks-actors.ts:221-224`, `ops/process.ts:237-250`).
- The journal row records the envelope. Neither `result` nor the row records which stored commandId or wallet ran (`executeAs`), so an auditor cannot tell what executed.
- `sweeper.ts:108-128` marks rows whose payload disagrees with the columns as FAILED `COMMAND_ID_MISMATCH`. Those rows parse cleanly, so they become retry sources for a command that names another pid, step or commandId. The leg does not compare the source with the retry target.
- Legacy-shape or malformed sources fail closed as `RETRY_SOURCE_MALFORMED` with no operator override.
- The retry replays the stored authenticated actorRef without re-authenticating it, so an identity revoked since the failure still runs with operator authority.
- Wallet rotation: with a real per-step lookup the leg fail-closes `ACTOR_MISMATCH` (no recovery). Under `any` there is no current-ownership check at all. The wallet used is the original actor's `[0]`, not the current owner's.

Fix: refuse sources whose reason is a corruption code, require `source.commandId === retryOf`, add `{executedCommandId, wallet}` to the row result, and re-check the actor with a freshness bound.

### R5-M-2. Retry occurrence is not request-idempotent
`ops/process.ts:240-244` counts prior RetryStep rows. Two concurrent requests read the same count and collide on the sys id: same operator replays, different operators get `REPLAY_MISMATCH`, and no double execution. Two sequential requests get `n` then `n+1`, which are distinct commands. If the first is PENDING (money requeue) rather than RUNNING, the sibling gate does not defer the second, and both run reconcile-first through the lock. Denied retries (`RETRY_NOT_FAILED`) also consume ordinals. Derive the occurrence from the targeted FAILED row (`retryOf`) so a retry of one failure has one id.

### R5-M-3. `CHECK_ERROR_MAX_ATTEMPTS` marks a step FAILED on a command that never passed ownership
`dispatch-exec.ts:111-117` lands FAILED when a check throws 8 times (about 10 minutes of backoff). Check errors happen at step 1, before ownership is proven. Under `any`, any caller's command that coincides with a store outage fails the step for everyone (`stepStateLeg` counts it). Only an operator retry recovers it, and that retry then executes the attacker-authored command (R5-M-1). Land CANCELLED instead.

### R5-M-4. Ledger-read deferrals are unbounded
R4-M-1 removed the false cap, but `DEFERRED` from `readState` (`sc-state.ts:187-215`, requeue with `incrementAttempt` at `dispatch-outcome.ts:257-283`) has no bound for money steps. A deterministically failing `shipmentState` (poison shipment) re-defers every 30 s forever, running full checks and a history read each cycle, and keeps the instance from halting. `attempt` also feeds the lease-recovery cap (`sweeper.ts:161`) and `CHECK_RETRY_MAX`, so 8 deferrals followed by one lease blip or one check blip land a terminal FAILED without a domain call. Cap deferrals via `ctx.attempt` and land a retryable FAILED `LEDGER_UNAVAILABLE`, and keep recovery budgets separate.

### R5-M-5. The sweeper counts cycles that never reached the executor as effect-ambiguous
`sweeper.ts:183-191` sets `incrementEffectAttempt: money` for every expired RUNNING money row. Rows left RUNNING by `LEASE_STALE_PREEXEC` (`dispatch-exec.ts:232-240`), an instance-read throw (`:68-74`) or `writeFailed` never called the domain. Five such cycles land `NEEDS_RECONCILE` without a call. Persist a fenced `effectStarted` marker immediately before `executor.execute` and count only rows that carry it. The cap-hit paths do each land FAILED exactly once (verified), and `effectAttempts` cannot be planted by a caller (see Verified-good).

### R5-M-6. Runner lock: the in-flight tick keeps draining and the probe does not prove the lock
- `stopProcessSweeper` awaits the whole in-flight `sweepOnce` (`sweeper.ts:243-259`). That tick can run up to 200 rows at up to 25 s each after the lock is lost, while another replica holds it. Row claims are CAS-bounded, but step-level overlap applies (R5-H-5). The tick never checks a "lost" flag.
- `background.ts:119-121` runs `SELECT 1`. That detects a dead connection, not a lost lock, for example behind a transaction pooler. Probe `pg_locks` for this backend's advisory lock instead.
- `await client.end()` in the connect-failure path (`:92-96`) can hang on a half-dead socket and stall the supervise loop.
- `PROCESS_RUNTIME_SINGLE_RUNNER` is still opt-in, and the request path (ops retry, future dispatch) is not covered by it.
- Verified: `query_timeout: 15_000` makes a hung probe reject, and loss triggers re-acquire (R4-M-3 FIXED for those two parts).

### R5-M-7. Start path: namespace and alias gaps
- The `sc:` pid namespace is unreserved for other workflows (`process-runtime-deps.ts:156,178`).
- `shipmentId` is used verbatim in the pid. Case or normalization aliasing against the ledger id is unverified, and `\w` is ASCII-only, so only case variants matter. Normalize one canonical form at start and in `boundShipmentId`.
- `JSON.stringify(args.context)` (`instance.ts:187`) can throw on BigInt or cyclic caller context.
- A colon-heavy pid can push `sys:` ids past `SYS_COMMAND_ID_RE`'s 250 characters (a 60-segment case measured 268), which makes retry impossible for that pid.

### R5-M-8. Shared mutable objects reach seams and executors
- `instances` is read-only: `InstancePort` exposes only `get` (verified). The `ProcessInstance` object returned is the same reference given to the checks, the policy seam (`checks-legs.ts:208-212`) and the executor (`dispatch-exec.ts:253-254`). It is not frozen, and `context.shipmentId` is what `boundShipmentId` reads. A buggy seam can redirect the adapter. The in-memory journal also returns payloads by reference.
- The `shipment` object in `executorDeps` is shared across executions.
- Seam `reasonCode` values are stored raw in `result` and echoed by `replay()` (`checks-legs.ts:197,203,214`, `dispatch-outcome.ts:99-102`). A seam output cannot carry deps-shaped data back, but it can carry unbounded text.
Deep-freeze the instance and sanitize seam reason codes.

### R5-M-9. `COMMAND_ROW_MISMATCH` has two behaviours
- The first branch (`dispatch-claim.ts:75-96`, claimed columns versus the passed command) requeues the row PENDING and due now with no attempt increment and no terminal write. A row reaching it is re-claimed every tick (head-of-line in the oldest-first `listPending`).
- The second branch (`:102-117`, stored payload versus columns) lands terminal CANCELLED through `fail`.
- The lock is taken on the passed command's pid (`dispatch-exec.ts:51`), not the row's. The release itself writes by `commandId`.
- The stored payload's `commandId` is not compared with the row's. The sweeper pre-checks it (`sweeper.ts:102-107`) and `dispatch()` inserts both from one command, so only a forged `resumeCommand` call reaches these paths (R4-M-4).
Make branch one terminal as well, and compare the commandId.

### R5-M-10. Sweeper scans and read amplification
- `listPending` and `listExpiredLeases` load every PENDING or RUNNING row across all pids with `.all()`, then sort and slice in JS (`repository.ts:298-327`).
- `isMoneyRow` runs a `getProcess` (up to 5,000-row read) per expired row, up to 100 per tick (`sweeper-legs.ts:22`).
- Rows that stay due (locked pids, deferrals) block the 100-row oldest-first window.

### R5-M-11. Liveness holes
- A ledger event with no `actor` fails closed (`REJECTED SC_EFFECT_FOREIGN`, `sc-reconcile.ts:59-62`). Correct, but the step can then never be completed through the runtime, and no operator path exists.
- `CancelProcess` is initiator-only. A counterparty cannot cancel a stuck instance, and there is no operator cancel (documented tradeoff, but the same SYSTEM-actor mechanism could provide it).
- The ops GET does not surface `view.truncated` (`ops/process.ts:145-166`). Past 5,000 rows a COMPLETED process can read ACTIVE or CANCELLED (R4-M-9 partial).

### R5-M-12. Sanitizer residuals
All R4-M-6 samples pass: the `==` padding case, mid-`=` secret, JSON-quoted values and token prefixes are redacted. Remaining: the 64-hex rule still rewrites tx and deliverable hashes in `lastError` to `[hex]` (hurts reconcile and ops tracing), and mnemonics are not covered.

## Nits / Suggestions
- `STEP_IN_FLIGHT` surfaces as `AWAITING_APPROVAL` (`dispatch-exec.ts:154-160`). Return a distinct status.
- `resolveRuntimeWorkflow` caches `undefined` results (`process-runtime-deps.ts:85`), so a definition registered after a first miss stays invisible until restart. For `workflowId === "supply-chain"` the canonical `"1.0.0"` is never looked up.
- The route's `STEP_ID_RE` (`ops/process.ts:43`) is broader than the command schema's kebab `STEP_ID_RE`, so mismatches deny at parse.
- The sibling-defer jitter is a fixed function of commandId, so a retried command always lands the same wake offset. Add per-wake entropy.
- `effectAttemptsOf` exists twice (kernel and package). Keep one.
- `runtimeChainId` is still optional in `DispatchDeps` and unpins when undefined.
- `DispatchDeps.moneyStepPrefixes` appears in three places with the default list copied (`checks-actors.ts:108`, `dispatch-exec.ts:27`, `sweeper-legs.ts:10`).
- `reconciled(offer)` compares client and hop count from the ledger but not hop content (receivers and amounts). A same-client, same-count plan created elsewhere reconciles to DONE.
- Three `canonicalJson` copies remain (registry, package store, `dispatch-replay.ts`).

## Verified-fixes
- **R4-H-1 retry authority: NOT-FIXED.** The re-derivation design is right: stored command re-validated through `parseExecutionCommand`, `ownership(original, ...)` run as the original actor so `matchedWallet` binds to that actor's wallet, executor receives `executeAs`, `RETRY_NOT_FAILED` precondition present (`checks-actors.ts:196-250`). But the route's actor is schema-invalid (R5-H-1), the second retry resolves to the envelope (R5-H-2), and the seams see the envelope (R5-H-4).
- **R4-H-2 pre-insert authorization: PARTIAL.** FIXED for `CancelProcess`, and the DB-side history window is real. NOT-FIXED for domain steps because `any` admits everyone (R5-H-3). Degrade-on-infra-error is acceptable: `instances.get` is not under the degrade path (a throw aborts before any row), and the post-insert leg re-runs ownership under the lock. Each degraded lookup costs the caller one request and lands one row, but R5-M-3 shows the row can later turn a step FAILED.
- **R4-H-3 step single-flight: PARTIAL.** The RUNNING-sibling gate is sound for non-own RUNNING rows, and the defer does not burn `attempt` or `effectAttempts` (`dispatch-exec.ts:143-162` requeues with neither flag). It does not cover the orphan of a timed-out row (R5-H-5), and `idempotencyKey` is dead.
- **R4-H-4 shipment binding: FIXED at executor, PARTIAL at start.** `boundShipmentId` requires `context.shipmentId` (`sc-state.ts:86-108`, `SC_SHIPMENT_UNBOUND`). `authorizeStart` receives the pid and enforces `pid === sc:<shipmentId>` for the supply-chain workflow (`process-runtime-deps.ts:158-179`). Initiator authentication, namespace reservation and alias handling remain open (R5-H-6, R5-M-7). No caller of `startProcess` exists.
- **R4-M-1 effectAttempts: FIXED, with residuals.** The counter lives in `result` and is bumped only by `reschedule(incrementEffectAttempt)` (`store.ts:149-157`, `repository.ts:206-276`). The cap is inclusive of the in-flight attempt (`dispatch-outcome.ts:153`). Check-error and deferral requeues do not bump it. Residuals: R5-M-4 and R5-M-5.
- **R4-M-2 retry route: PARTIAL.** `RETRY_NOT_FAILED`, operator identity in `actorRef` and memoized GET are present. The operator ref is invalid (R5-H-1), and the occurrence is not request-idempotent (R5-M-2). The capability gate claim was a false positive per the brief; unverified here.
- **R4-M-3 runner lock: PARTIAL.** `query_timeout` and re-acquire are present. R5-M-6 residuals.
- **R4-M-4 stored-vs-column consistency: FIXED for the row-integrity part.** Row-column and payload-versus-column mismatches fail closed with the lease released. The first branch is non-terminal (R5-M-9).
- **R4-M-5 curated seam deps: FIXED.** `sharedDeps` is `{...executorDeps, instances, resolveWorkflow}` (`dispatch-exec.ts:84-88`). `journal` and the auth seam do not reach seams or executors. Residual: shared mutable objects (R5-M-8).
- **R4-M-6 sanitizer: FIXED** for the stated classes (local run). R5-M-12 residuals.
- **R4-M-7 wait/timeout config pin: FIXED** at registration (`workflow-validation.ts:55-73`). The ad-hoc payload path remains, as accepted.
- **R4-M-8 missing event actor: FIXED** (unattributed marks are foreign and REJECTED, no TypeError). Liveness cost in R5-M-11. `reconciled(offer)` takes plan shape from ledger state, not the payload.
- **R4-M-9 truncation and memoization: PARTIAL.** `ProcessView.truncated` exists but the ops GET does not return it. Memoization works (R5 nit on negative caching).
- **R4-M-10 start validation: FIXED.** `ActorRefSchema` on the initiator, 8,192-byte context bound, strict `^\d+$` chain id. A BigInt or cyclic context still throws (R5-M-7).
- **R4-M-11 lock counting: FIXED.** `isProcessLocked` counts holders only (`locks.ts:30-46`). Recovery can slip into the release-to-next-waiter gap, bounded by CAS.

## Verified-good
- **Sibling gate ordering (Q3).** `claim` precedes `listByInstance`, so of two concurrent claims on one step at least one sees the other RUNNING, and a mutual defer is jittered. The defer requeue carries no increments. A zombie RUNNING sibling blocks for at most its lease plus a sweep, then the sweeper recovers it. Starvation is bounded by lease expiry.
- **effectAttempts seeding (Q6).** `insert` writes `result: null` (`store.ts:375`, `repository.ts:86`). Only `complete` (terminal) and `reschedule` write `result`, and dispatch passes no result. A caller cannot plant a near-cap value, and a DONE result with an `effectAttempts` key is terminal and never read as a counter. Cap-hit rows land FAILED `NEEDS_RECONCILE` once (`dispatch-exec.ts:220-226`, `dispatch-outcome.ts:153-159`). Lease recovery also terminates: `attempt >= 8` or `effectAttempts >= 5` ends in FAILED.
- **Initiator compare (Q2).** Types must agree. Pinned-chain wallets compare on `namespace#value.toLowerCase()` with the namespace matched exactly (`eip155:0137` is excluded). Other refs compare as exact strings. Variants fail closed, and refs come from the authenticated actor. The TOCTOU between pre-insert and post-claim re-runs the same leg under the lock, and the initiator is immutable.
- **Curated deps and `InstancePort` (Q7).** `InstancePort` has no mutators. A seam verdict cannot return deps.
- **Row-mismatch release (Q8).** The release writes by `commandId` with the fenced lease, so a corrupt pid in the payload cannot redirect it. The only unfenced leg is the sweeper's corrupt-row terminal claim, which takes the row's own pid lock.
- **Runner lock (Q9).** A hung probe rejects after `query_timeout` and triggers loss. The sweeper timer stops and re-acquire follows jittered backoff. Claim CAS bounds any overlap.
- **Retry id collisions (Q10).** A collision reads as replay or `REPLAY_MISMATCH` (denied), never double execution.
- **`any` on money steps (Q11).** A chain-pinned wallet is still required (`checks-actors.ts:155-163`). Unpinned only when `runtimeChainId` is undefined. A walletless `any` is permitted only on non-money steps, such as `system.gate`.
- **Reconcile (Q12).** Plan shape and client come from `shipmentState` ledger events, not the payload. Missing or empty actor fails closed (REJECTED), never open.
- Kind-to-stepType binding, reserved `sys:` and `init:` ids, exact init-row identity, strict payload schemas, hop pin in the definition, registry freeze and drift check, fenced complete and reschedule at every call site, `dispatch()` replay requires an identical canonical command including the verified actor.
