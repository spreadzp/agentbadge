# Re-Review Findings — process-runtime (EPIC-245) round 2

## Scope
Path prefixes: `pr/` = `wt-epic-245/src/server/lib/process-runtime/`, `db/` = `packages/database/src/repositories/`. Reviewed: `pr/{types,text,workflow-validation,commands,ports,ports-checks,checks,checks-actors,locks,dispatch,dispatch-exec,sweeper,executors,instance,index}.ts`, `pr/steps/*`, `pr/workflows/*`, `pr/adapters/{supply-chain,sc-payloads}.ts`, `src/server/routes/ops/process.ts`, `src/config/env/process-runtime{,-types}.ts`, `db/process-journal-{store,repository}.ts`. Not provided, so unverified: the econ-ledger domain functions (`settleHop`, `shipmentState`, ...), the `ExpectedActorLookup` implementation, any wiring of `dispatch`/`startProcessSweeper`/`resolveWorkflow` (grep finds no caller of `dispatch`, `dispatchSystem`, `systemCommandId`, `ensureSupplyChainWorkflow` or any lookup), and the Prisma column type of `result`.

## Verdict
**REQUEST CHANGES.** Keep the supply-chain executor off live funds until High 1 to 4 are closed.

Both previous Criticals are closed as Critical: system kinds are refused at the public entry and re-derived on the internal one, the prepend-a-0x trick is narrowed, the false-DONE path is fenced, a live in-process row can no longer be rescheduled, and executors have a hard timeout. No new Critical was found. Of the six previous Highs, H-1, H-4 and H-6 are fixed or mostly fixed, and H-2, H-3 and H-5 are partly fixed.

What stops an APPROVE is that several fixes are real only for the shape the author tested:
- The actor boundary is still a convention. `undefined` from the lookup still means "unconstrained", and `dispatch` still takes `actorRef` from the command it is handed.
- The money step can still run twice after a crash or a DB error on `complete`. The adapter passes no idempotency key and nothing reconciles against the ledger.
- `shipmentId` is not bound to the process instance.
- On Postgres the fenced `complete` probably reports a false `LEASE_LOST` for most multi-key results, so typed denials never reach callers.
- A domain-level error from any participant still bricks the instance with no cancel or retry path.

## Critical
None confirmed.

## High

### H-1. Actor ownership is still fail-open by return value, and the money identity can diverge from the checked identity
Evidence:
- `ports-checks.ts:97-100` and `checks.ts:146-155`: the lookup returns `ActorRef | undefined`, and `undefined` skips the whole ownership leg. "Mandatory lookup" (`checks.ts:140`) is satisfied by `() => undefined`, which is exactly `allowUnconstrainedActor` without the flag. The same applies to a lookup that returns `undefined` for `CancelProcess`: the lookup is called with `step: undefined` (`checks.ts:146-149`), so a step-keyed lookup returns `undefined` for every cancel and anyone can cancel any ACTIVE money process.
- `checks-actors.ts:38-47`: the wallet constraint applies only when the EXPECTED actor carries a wallet ref. A wallet-less expected actor (for example `did:web` only) falls back to "any shared ref", so a caller holding that shared ref can carry any wallet refs, and the adapter acts as the first one (`supply-chain.ts:84-89,144`).
- Same file: the check is "some expected wallet is present in the given refs", but the adapter takes the FIRST wallet ref of any chain. An actor with refs `[wallet(0xB), wallet(0xA)]` against expected `0xA` passes the check and the adapter acts as `0xB`. This matters whenever the auth layer can emit more than one wallet per actor.
- `evmAddressOf` accepts `eip155:<any chainId>`. The money address is then used on Arc, so a wallet ref from another chain is treated as the Arc identity (not the same owner for smart-account or counterfactual addresses).
- `dispatch(raw, deps)` (`dispatch.ts:178-190`) parses a shape. It cannot authenticate who produced `actorRef`. The expected wallet is public ledger data, so any call site that forwards an `actorRef` from a request body reproduces the original C-1 for domain kinds (`CompleteStep` on `settle` with the payer's wallet). The previous recommendation, a branded type produced only from a verified session, was not implemented.
- `allowUnconstrainedActor` is a plain optional boolean on `DispatchDeps` (`dispatch.ts:55`), inherited by `SweeperDeps`. It is not reachable from env config (`process-runtime.ts` returns only `enabled`, `sweepIntervalMs`, `executorTimeoutMs`), and no wiring was provided, so I cannot show it is set in production. Nothing in code ties it to non-production either.
- If the sweeper is wired without the same `expectedActor`, every resumed domain row is denied `ACTOR_LOOKUP_UNCONFIGURED` and journaled CANCELLED (terminal), including approval-deferred and recovered money rows.

Exploit (conditional on a call site that forwards a body actor, or a lookup that returns `undefined`/wallet-less for a money step): submit `CompleteStep` on `settle-0` with `actorRef` carrying the public payer wallet.
Fix: make the lookup return a tagged result (`{kind:"actor"}`, `{kind:"any", reason}` or `{kind:"none"}`) and deny anything else. Require a wallet on the expected actor for every `supply-chain.*` step. Compare the exact matched wallet and pass THAT address into the adapter. Pin the namespace to the deployment chain id. Accept only an `AuthenticatedCommand` brand at `dispatch`. Define cancel authority explicitly (initiator from the init row, or an operator role).

### H-2. A money step can still execute twice (or be marked FAILED while paid) after a crash, a DB error, or a malformed executor outcome
Evidence:
- `dispatch-exec.ts:216-220`, `:234-242`, `:253-257`: `done()`/`requeue()` run outside any try/catch. A throw from `journal.complete` (transient DB error) escapes the lock callback, leaving the row RUNNING with the effect already committed.
- `dispatch-exec.ts:214-264`: the `switch (outcome.status)` has no `default`. An unknown status returns `undefined` from `executeClaimed`, and a non-object outcome throws a TypeError at `:214`. Both strand the row RUNNING. `sanitizeEcho(outcome.message)` at `:238-240` throws on a missing message for the same reason.
- `sweeper.ts:145-166` (leg 2): the recovery of every such stranded row is `reschedule(incrementAttempt)` up to 8 times, then leg 1 re-runs the command. This is automatic for money steps.
- `supply-chain.ts:226-236`: `settleHop` is called without `commandId` or any idempotency key, and nothing reads the ledger first (`LedgerPort.seqFor` is still unused). Outcome (a): the domain is not idempotent, so the payer is charged twice. Outcome (b): the domain refuses with `ShipmentOrderError`, which becomes FAILED `SC_ORDER_GUARD` (`supply-chain.ts:266-269`), so the journal says failed and the instance halts while the ledger says paid.
- The same hole opens after `EXECUTOR_TIMEOUT` (see M-4): the orphan keeps running while the row is FAILED.
What the fence did fix: a stale owner can no longer write DONE over a re-claimed row, and a live in-process row is skipped by leg 2 (see Verified-fixes C-2).
Fix: treat the effect as a two-phase operation. Pass `commandId` as the idempotency key into the domain and reconcile against the ledger before any retry of a money step. Make leg 2 move expired money rows to an explicit NEEDS_RECONCILE state instead of PENDING. Wrap everything after the executor call in a catch that records FAILED_UNKNOWN. Add a fail-closed `default` branch.

### H-3. `shipmentId` is caller payload, not bound to the process instance
Evidence: `sc-payloads.ts:27-76` (every payload carries `shipmentId`), `supply-chain.ts:129,156-161,171,188,219-236,252`, `ExecutorContext` carries no instance (`ports.ts:20-30`). The hop pin (`config.hopIndex`) protects the hop only. `startProcess` (`instance.ts:204-270`) stores `context` as opaque data, authorizes nothing, and lets the first caller choose `workflowId@version` for a caller-chosen pid.
Exploit: an actor who legitimately owns steps in instance P (shipment A) and is a participant in shipment B submits `settle-0` with `shipmentId: B`. After P's `gate-0` releases, `settleHop(B, 0, ...)` runs without B's own gate, ordering, or workflow, P journals `settle-0` as DONE (so A's real settle is blocked forever with `STEP_ALREADY_DONE`), and the ledger and journals disagree. Domain guards (payer must be actor) limit the blast radius to shipments the actor already participates in, which I could not verify.
Also: a `startProcess` for a shipment-bound pid with a weaker or different `version` pins the process for the real shipment (first caller wins), and `offer` accepts any number of hops (`max(64)`) regardless of the version's hop count.
Fix: store `shipmentId` and `hopCount` in the init row at start, pass the instance into `ExecutorContext`, ignore or reject a payload `shipmentId` that differs, derive the version from the offer, and authorize `startProcess`.

### H-4. FAILED is terminal for the whole instance, domain errors become FAILED, cancel/retry are unreachable afterwards
Evidence:
- `supply-chain.ts:264-270`: every domain throw (a bad `offerRef`, a bad hash, `ShipmentOrderError`) returns FAILED, not REJECTED. Only adapter-boundary failures were moved to the denial leg.
- `instance.ts:111-115`: any FAILED row with no PENDING/RUNNING row sets status FAILED. `checks.ts:174-179` then denies everything, including `CancelProcess`. `checks.ts:219-224` makes the step permanently `STEP_FAILED`.
- `RetryStep` is a system kind, bound to `system.*` steps only (`checks.ts:202-207`), and nothing in the tree issues it (grep: no caller of `dispatchSystem` or `systemCommandId`). So no FAILED money step is ever retryable, and "RetryStep on a FAILED step resumes" cannot happen. Even in the one case where another PENDING row keeps the instance ACTIVE, a successful retry leaves the old FAILED row in history, so `halted` flips to FAILED as soon as nothing is pending (`instance.ts:111-115` never discounts a resolved failure).
Exploit (griefing): a counterparty who is the expected actor for `accept-i` or `handoff-i` submits a domain-invalid payload once. The instance is FAILED with no cancel and no recovery, so any funds the shipment holds are stuck behind DB surgery (what the domain holds at `createShipment` was not visible to me).
Fix: map domain guard refusals (`ShipmentOrderError`, validation) to REJECTED. Reserve FAILED for "effect state unknown". Allow `CancelProcess` and an operator retry on FAILED instances. Compute `halted` from unresolved failures only, and ignore lifecycle step ids there.

### H-5. Fencing is incomplete: leg-2 writes are unfenced, the fence parameter is optional, and the lease/timeout invariant is unenforced
Evidence:
- `sweeper.ts:146-154` (`complete(FAILED)`) and `:160-164` (`reschedule`) pass no fence. In one process, `isProcessLocked` (`:141`) protects a live row, and a PENDING-only `claim` means a concurrent dispatch cannot take the row between the check and the write, so a live in-process row cannot be failed. Across replicas, nothing protects it: a second replica sees an expired lease on a live row at `attempt >= 8`, fails it unfenced, and the original executor's fenced DONE returns null (`LEASE_LOST`) after the money moved.
- `ports.ts:198-215`, `process-journal-store.ts:244-259`: `fence?` is optional on `complete` and `reschedule`, and both stores treat `undefined` as unfenced (`repository.ts:30-36`, `store.ts:363,385`). A future call site that drops the argument compiles and silently restores the old C-2. Today only the two leg-2 calls omit it.
- `dispatch-exec.ts:20-21,36-37`: lease 30 000 ms and executor timeout 25 000 ms are hard-coded; `process-runtime.ts:32-43` allows `PROCESS_EXECUTOR_TIMEOUT_MS` up to 600 000 and nothing validates `executorTimeoutMs + check budget < leaseMs`. The lease is set before claim, checks (lookup, history read, policy, consent) are unbounded, and the timer starts after them. Single process: masked by the lock. Multi-replica: leg 2 can recover a live row.
- No single-runner guard exists in config (`process-runtime.ts` has only `enabled`, `sweepIntervalMs`, `executorTimeoutMs`).
Fix: make `fence` required on both methods and add a separate `recoverExpired(commandId, observedLease)` for the sweeper (the row view already has the lease fields). Derive `leaseMs` from `executorTimeoutMs` plus a bounded check budget. Refuse boot with more than one runner until an advisory lock lands.

### H-6. Postgres `complete` probably reports a false `LEASE_LOST` for most multi-key results
Evidence: `repository.ts:47-65,196` compares `JSON.stringify(row.result ?? null)` with `JSON.stringify(outcome.result)`. If `result` is a `jsonb` column (the usual Json mapping on Postgres), the database returns keys ordered by length then bytes, not insertion order. Examples built by `dispatch-exec.ts`: `{reasonCode, message}` returns as `{message, reasonCode}`, `{verified, outcome}` as `{outcome, verified}`, `{timedOut, deadline}` as `{deadline, timedOut}`, `{shipmentId, jobs}` as `{jobs, shipmentId}`. The compare fails, `complete` returns null, and `executeClaimed` returns `IN_FLIGHT / LEASE_LOST` although the row is terminal. The in-memory store cannot show this, so unit tests will not either.
Impact: typed denials never reach callers on Postgres (the leg that H-3/H-4 rely on), successful steps look in flight, and a client that retries with a new `commandId` gets `STEP_ALREADY_DONE`. Not a safety break, but it makes the LEASE_LOST signal meaningless as an ownership alarm.
Fix: compare with a canonical (sorted-key) serialization, or drop the result compare and prove ownership by `(status, leaseOwner IS NULL, updatedAt)` or an affected-row count. Add a test against real Postgres.

## Medium

### M-1. Domain kinds are not bound to step types, and `system.*` steps accept caller payload
`checks.ts:202-207` binds only system kinds to `system.*`. `CompleteStep`, `AcceptHandoff`, `SubmitEvidence` still drive any step, including `settle-i` (previous H-2 for domain kinds is open) and `system.*` steps. With no `config`, `system.wait`/`system.timeout` read `until`/`deadline` from the caller (`wait.ts:31-32`, `timeout.ts:38-39`), so the cooling-off wait can be skipped and the timeout path forced; `system.notify` takes `message` from the caller and sends it through the official channel (`notify.ts:27-31`). Nothing issues system commands, so external callers are the only way to advance these steps today. Add `allowedKinds` per step in the definition and require `config` for wait/timeout/notify.

### M-2. Per-hop factory: unpinned fail-open, step cap, and registry lifecycle
- `supply-chain.ts:108-119`: `pinned === undefined` passes. A registered workflow whose supply-chain steps lack `config.hopIndex` silently loses H-1. `registerDefinition` does not require it (`registry.ts:75-122`).
- `supply-chain.v1.ts:24,49-87` vs `types.ts:185`: 1 + 5 x hops exceeds the 256-step cap for hops 52 to 64. `buildSupplyChainWorkflow` and `OfferPayload` (`max(64)`) accept them, `registerDefinition` rejects, and `ensureSupplyChainWorkflow` returns `undefined` quietly.
- Only `1.0.0` registers at import. `1.0.0-h<N>` exists only after `ensureSupplyChainWorkflow`, which has no caller. After a restart or on another replica, a deferred row for such an instance hits `WORKFLOW_UNRESOLVED` (`checks.ts:187-192`) and is journaled CANCELLED permanently (sticky transient denial, previous M-2 residual). `resolveWorkflow` must call `ensureSupplyChainWorkflow` for the `h<N>` pattern.
- Registration itself is synchronous end to end (`registry.ts:106-121`), so two callers cannot race the same version: no thread-safety issue.

### M-3. `CHECK_ERROR` requeue has no cap or backoff, and other pre-executor awaits are unguarded
`dispatch-exec.ts:109-126` requeues with `incrementAttempt` and no `scheduledAtMs`, so the row is due on the next tick. Leg 1 never reads `attempt` (`sweeper.ts:86-131`), so a poison row (a lookup that throws for a missing instance, a persistent policy error) re-runs every sweep forever and grows `attempt` without bound. A caller can create such rows for arbitrary pids because dispatch inserts before checking. `deps.instances.get` and `journal.claim` (`dispatch-exec.ts:39,90-93`) are outside the try, so a throw there strands the row RUNNING until lease expiry.

### M-4. Executor timeout leaves an orphan, leaks timers, and unrelated awaits can hold the lock forever
`dispatch-exec.ts:182-194`: `Promise.race` does not cancel the executor. After timeout the row is FAILED while the domain call may still commit (journal FAILED, ledger paid), outside the lock. The `setTimeout` is never cleared or unref'd, so each run leaves a timer of up to 600 s alive. Only the executor is bounded. A hung `expectedActor`, policy, consent, or DB await holds the pid lock indefinitely, and because `isProcessLocked` is true for queued waiters too (`locks.ts:35-36`), a sustained flood of commands for a pid starves its sweeper recovery (`sweeper.ts:93,141`).

### M-5. Sanitizer gaps and unsanitized paths
`text.ts:8-17`: control/format/line-separator characters are stripped before redaction, so `\u2028`, zero-width splits of `https://`, and ESC bytes are handled (the ANSI remainder is harmless text). Gaps: only `http(s)://` is redacted, so `postgresql://user:pass@host/db` (typical in Prisma errors), `redis://`, `wss://` pass; percent-encoded URLs (`https%3A%2F%2F...`) pass; `TOKENISH_RE` needs a leading `?` or `&`, so `token=abc`, `apiKey: abc`, JSON `"secret":"abc"`, `Authorization: Bearer ...`, JWTs and bare hex keys pass. Unsanitized paths: DEFERRED `outcome.note` (gate `reason` is provider text) goes to `lastError` raw (`dispatch-exec.ts:253-256`), DONE `result` is only size-capped (`:216-219`) and the response returns the UNcapped `outcome.result` (`:224`), `reasonCode` from executors/providers is interpolated raw (`:77,240`), and `denied()` echoes the caller-supplied `commandId` unbounded (`dispatch.ts:183-188`). The ops route returns `result` and `lastError` (`process.ts:109-110`).

### M-6. Volatile-journal guard is an allowlist
`dispatch-exec.ts:22,164-167`: only the prefix `supply-chain.` is covered, a `moneyStepPrefixes: []` wiring turns the guard into a no-op, and a custom list replaces the default instead of extending it. Any future money domain (escrow, 249+) is unguarded by default. `journal.volatile !== false` is correctly fail-closed for a missing flag. Invert it: every non-`system.` step is money-capable unless its executor declares otherwise. `system.notify` has external side effects and is not covered either.

### M-7. Definitions and config are mutable shared objects
`registry.ts:120-129` hands the same objects to every consumer, `supply-chain.v1.ts:26-39` reuses ONE `hop` object as `config` for all five steps of a hop, and gate providers/executors receive the live `step`/`instance` (`gate.ts:54`, `ports.ts:20-30`). A provider can mutate `config.hopIndex` or `dependsOn` for every instance. `config` is `z.record(z.string(), z.unknown())` with no size, depth, or key allowlist (`types.ts:166-169`); it does not reach the journal or the ops route, so I found no leak and no proven prototype-pollution path. Deep-freeze definitions and validate known config keys. `resetDefinitions`, `resetExecutorsForTests`, `resetProcessSweeperForTests` are exported (`index.ts`) and callable in production; `resetDefinitions()` would CANCEL every deferred row via `WORKFLOW_UNRESOLVED`.

### M-8. Journal growth and pre-auth inserts persist (previous M-1 not fixed)
`dispatch.ts:202-211` inserts before instance, actor, or step checks, for any pid, and `listByInstance`, `listPending`, `listExpiredLeases` still load whole tables or histories (`repository.ts:252-292`). The `commandId` space is global, not per actor, and commandIds are returned by the ops route; a known id inserted first turns the owner's real command into `REPLAY_MISMATCH`.

### M-9. Adapter still forwards unvalidated structures to the domain
`sc-payloads.ts:54-55`: `roles` and `evidenceRefs` are `z.unknown()` and go straight to `handoffHop` (`supply-chain.ts:203-204`). `txHash`, `policyRef` in `VerifyPayload` are caller assertions. Safe only if the domain validates them (unseen).

## Nits / Suggestions
- `sameActor` ignores `actor.type`; an `AI_AGENT` can satisfy a `HUMAN`-only expectation by sharing a ref.
- The ops route computes no `definitionDrift` in the response (`process.ts:94-102`); `getProcess` returns it (`instance.ts:174-178`) but it is neither surfaced nor enforced in `dispatch`, so the pinned `definitionHash` detects nothing (previous M-6 cosmetic).
- `halted` counts a FAILED row of any stepId, including `$cancel`/`$init` (`instance.ts:111-115`); a LEASE_EXPIRED_MAX_ATTEMPTS on a cancel row would fail the instance.
- `dispatchSystem`, `resumeCommand`, `sweepOnce`, `registerExecutor`, `withProcessLock` are exported from the barrel, so the "internal" boundary is a naming convention. `dispatchSystem` skips `commandMatchesRow` on duplicates (`dispatch.ts:250`).
- `DEFERRED` with an unparsable `scheduledAt` becomes `scheduledAtMs: null` (due immediately, `dispatch-exec.ts:252-256`). A gate `HOLD`/`DISPUTED` re-defers forever with no attempt counting or escalation.
- Retrying with a fresh `issuedAt` and the same `commandId` is a `REPLAY_MISMATCH`, not a replay (`dispatch.ts:213-219`); document it as an idempotency-key contract.
- `BigInt(fence.untilMs)` throws on a non-integer `now()` (`repository.ts:34`).
- `stopProcessSweeper` does not await the running sweep and resets `_running` (`sweeper.ts:230-238`).
- Leg 1 does not check that the parsed command's `processInstanceId`/`stepId`/`kind` equal the row columns (`sweeper.ts:97-122`); it locks the row's pid but `executeClaimed` locks the command's.
- Ops route does not validate `:id` with `PROCESS_INSTANCE_ID_RE`; `capabilityGate()` still takes no capability argument (`process.ts:74`).
- Cancel does not unwind escrow or holds; document that it is a marker.
- `isUniqueViolation` still matches any message containing "unique" or "duplicate" (`repository.ts:24-27`).

## Verified-fixes
- **C-1 forged identity: PARTIAL.** Fixed: system kinds refused at `dispatch` (`dispatch.ts:191-197`); `dispatchSystem`/`parseExecutionCommand` re-derive the id from (kind, pid, step) (`commands.ts:213-229`); `sys:`/`init:` refused on domain kinds (`commands.ts:140-148`); system kinds drive only `system.*` (`checks.ts:202-207`); adapter takes wallet refs only (`supply-chain.ts:84-89`); wallet-constrained `sameActor`. Open: H-1.
- **C-2 double execution: PARTIAL.** Fixed: fenced `complete`/`reschedule` with a unique per-attempt owner (all seven call sites in `dispatch-exec.ts` pass `lease`); null becomes `LEASE_LOST`, never a false DONE; leg 1 and leg 2 skip a pid whose lock this process holds; executor timeout is terminal FAILED. Open: H-2, H-5, H-6.
- **H-1 gate per hop: FIXED** (factory, `config.hopIndex` pin, `SC_HOP_SCOPE`), with M-2 (unpinned fail-open, step cap, registration) and H-3 (shipment binding) as residuals.
- **H-2 kind decorative / no cancel: PARTIAL.** `CancelProcess` is a real transition (`dispatch-exec.ts:149-153`, `instance.ts:88-94`) and system kinds are bound. Domain kinds are unbound (M-1). No cancel authority rule (H-1).
- **H-3 FAILED semantics: PARTIAL.** Boundary refusals now go to CANCELLED/DENIED (`dispatch-exec.ts:228-232`) and never mark a step FAILED. FAILED is still terminal for the instance and domain errors are FAILED (H-4).
- **H-4 idempotency squatting: FIXED.** Parse before insert, reserved ids, exact `isInitRow` (`instance.ts:72-76`), replay compare including `actorRef`.
- **H-5 fencing: PARTIAL.** Unique owner and fenced writes landed; leg 2 and multi-replica remain (H-5 here).
- **H-6 money bindings: MOSTLY FIXED.** Receiver, amount, and client come from the plan or the actor, never payload. Residuals: H-3, M-9, chain-agnostic wallet (H-1).
- **M-1 journal growth: NOT FIXED** (M-8).
- **M-2 replay ignores request: FIXED** for identical-command replays (`dispatch.ts:147-157`). Transient denials still stick (M-2 here).
- **M-3 system-step params: PARTIAL.** Config-first works when `config` exists; payload fallback remains (M-1 here).
- **M-4 executor timeout / reentrancy: PARTIAL.** Executor bounded and reentrancy detected (`locks.ts:42-45`); orphan, timers, and unbounded non-executor awaits remain (M-4 here).
- **M-5 startProcess replay: FIXED** (pid regex, replay compare, `REPLAY_MISMATCH`). It is still unauthorized and unbound (H-3).
- **M-6 registry immutability: PARTIAL.** `definitionHash` is pinned in the init row; drift is neither enforced nor surfaced.
- **M-7 echo sanitizer: PARTIAL** (M-5 here).
- **M-8 check-layer throw: PARTIAL.** `runSystemChecks` throws are requeued; no cap, and other pre-executor awaits are unguarded (M-3 here).
- **M-9 gate: FIXED.** Absent provider defers, never releases; `holdMs` is finite and capped at 1 h (`gate.ts:26-27`). Unbounded re-defer is a nit.
- **M-10 volatile journal: FIXED with caveat** (allowlist, M-6 here).
- **M-11 sweeper: FIXED.** `enabled === true` required (`sweeper.ts:206`), unparsable rows are claimed under the lock, `COMMAND_ID_MISMATCH` is checked, leg 1 skips locked pids. The sweeper still does not read `PROCESS_RUNTIME_ENABLED` itself; wiring must pass it.

## Verified-good
- Parse-before-insert; system kinds cannot reach the journal through `dispatch`; the sys id encode/decode round-trips (`encodeURIComponent` removes `:` from segments) and is compared to the command fields.
- Owner token `"${leaseOwner}:${randomUUID()}"` is a CSPRNG v4 value per attempt: two dispatches on different pids cannot share one, and a reuse is not plausible. The sweeper's unparsable-row path uses the constant owner `"sweeper"`, but both writers there write the same terminal FAILED, so it is harmless.
- `claim` lands only on PENDING; complete/reschedule are conditional updates plus re-read; terminal states never reopen; `claim` cannot take over an expired RUNNING row, so recovery is only via leg 2 then leg 1.
- Cancel semantics: `$cancel` is filtered from instance step derivation (`instance.ts:79-85`); `checks.ts` sets contain it harmlessly because `STEP_ID_RE` bans `$`; cancel on a COMPLETED, FAILED, or CANCELLED instance is denied `INSTANCE_NOT_ACTIVE`; cancel on a missing instance is denied `INSTANCE_NOT_FOUND` (journaled CANCELLED); pending rows resumed after a cancel are denied, not executed.
- The hop pin lives in the definition, not in payload; adapter payload schemas are `.strict()`, so extra keys are rejected as `SC_INVALID_PAYLOAD` rather than shifting the pin. A caller cannot reach step N directly: `dependsOn` is enforced against journal DONE rows (`checks.ts:231-237`).
- The REJECTED to CANCELLED leg does not mark steps failed. Probing: the ownership check runs before step-state checks, so only the step's expected actor sees `STEP_ALREADY_DONE`/`SC_INVALID_PAYLOAD` distinctions, and replays require the identical command including actor. Acceptable for owners; it becomes a state oracle for any authenticated caller on steps where the lookup returns `undefined` (H-1).
- `planHop` is read outside the domain's hop lock, but the plan (receiver, amount) comes from the offer; if it is immutable after `createShipment` there is no TOCTOU window, and `settleHop` receives plan values rather than payload values. `SC_PLAN_UNRESOLVED` is reachable on a hop with a receiver but no `planAmountUsdc` (settle only), as a fail-closed REJECTED.
- `locks.ts`: entries are removed in `finally` with the correct tail compare, held keys are dropped per chain (no leak from finished ALS chains), reentrancy on the same pid throws, and the ALS key set contains pid keys only, so the domain's `withHopLock` (a separate map) cannot deadlock against it. An event-emitter callback that runs outside the executor's async context would queue on the lock instead of throwing, but the executor timeout bounds that wait.
- Registry registration is synchronous, canonical-compare based, and idempotent for the deterministic builder.
- Config validates the sweep interval and executor timeout at boot; ops route keeps gate-before-auth, a clamped `limit`, and omits `payload`, `actorRef`, and `config`.
