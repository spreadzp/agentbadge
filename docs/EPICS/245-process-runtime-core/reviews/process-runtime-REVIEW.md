# Review Findings — process-runtime (EPIC-245)

## Scope
Path prefixes: `pr/` = `wt-epic-245/src/server/lib/process-runtime/`, `db/` = `packages/database/src/repositories/`. Reviewed: `pr/{types,workflow-validation,commands,ports,ports-checks,locks,checks,dispatch,sweeper,executors,instance,index}.ts`, `pr/steps/*`, `pr/workflows/*`, `pr/adapters/supply-chain.ts`, `wt-epic-245/src/server/routes/ops/process.ts`, `wt-epic-245/src/config/env/process-runtime.ts`, `db/process-journal-store.ts`, `db/process-journal-repository.ts`. Not provided, so unverified: the econ-ledger domain functions (`createShipment`, `settleHop`, ...), `capabilityGate`/`operatorAuth`, and any call site that builds an `ExecutionCommand` from a request. Every "money" conclusion below states what depends on that unseen code.

## Verdict
**BLOCK** (for enabling the supply-chain adapter against a live executor; the read-only ops route and the DAG/registry pieces are fine to merge behind the flag).
Two Critical defects are provable from the attached code alone. (1) Actor identity, including the "SYSTEM" actor, is a self-asserted field that the kernel never authenticates, and system-kind commands skip the only ownership check. (2) The lease/sweeper design can re-run a money step while the first run is still live, and `dispatch` discards the null result of `journal.complete`, so the journal and the ledger can disagree. The High items (step-granular state vs per-hop payloads, `kind` ignored, FAILED semantics, unfenced `complete`) must also be resolved before money flows through it.

## Critical

### C-1. Identity is caller-asserted; SYSTEM actor + system kind bypasses ownership and drives any dependency-ready step, including `supply-chain.settle`, as an arbitrary 0x address
Evidence:
- `pr/checks.ts:122-129`: the only identity gate is `sys !== (command.actorRef.type === "SYSTEM")`. This checks that two fields the caller wrote agree with each other. `actorRef.type` is a free enum in `types.ts:75-82,86-92` and nothing proves the command came from the runtime.
- `pr/checks.ts:130`: `if (!sys && ctx.expectedActor)` means ownership is skipped for every system kind. It is also skipped when `DispatchDeps.expectedActor` is omitted (`dispatch.ts:40` is optional) or when the lookup returns `undefined` ("unconstrained"). This is a fail-open position the header comment (`checks.ts:6-11`, "fail-closed everywhere") does not list.
- `pr/checks.ts:196-205`: system kinds are also exempt from `currentSteps`.
- `pr/dispatch.ts:219-237`: the executor is chosen from `check.step.stepType` only. `command.kind` is never consulted, so `WakeStep` on `settle` runs the settle executor.
- `pr/dispatch.ts:116`: `dispatch()` takes a typed `ExecutionCommand` and never calls `parseExecutionCommand`. The only caller of the parser is the sweeper (`sweeper.ts:89`).
- `pr/commands.ts:54-59`: `systemCommandId()` has no caller anywhere in the attached tree (grep), so no runtime component issues system commands that this exemption exists for.
- `pr/adapters/supply-chain.ts:132-137,165-171`: the money identity is the first `externalReference` whose `value` looks like `0x`+40 hex, whatever its `namespace` or `referenceType`. It is then passed as `actor` to `acceptShipment/handoffHop/settleHop/verifyHop` (`:190-252`).

Exploit (any code path that hands a client-supplied command to `dispatch`):
```
{ commandId: "sys:WakeStep:<pid>:settle:1", kind: "WakeStep", stepId: "settle",
  processInstanceId: "<pid>",
  actorRef: { type: "SYSTEM", externalReferences: [{ namespace:"eip155", referenceType:"address", value:"0x<victim payer>" }] },
  payload: { shipmentId, hopIndex, amountUsdc, receiver:"0x<attacker>" }, issuedAt }
```
This passes `ACTOR_TYPE_MISMATCH`, skips `expectedActor` and `currentSteps`, and reaches `settleHop(..., actor = victim, receiver = attacker)` once `gate` is DONE.

Second variant (needs a non-system command, with `expectedActor` configured): `sameActor` (`checks.ts:97-100`) accepts a match on ANY shared reference, while the adapter picks the FIRST 0x-shaped reference. A caller who legitimately owns a non-0x reference that the lookup expects can prepend someone else's 0x reference. The authorization check and the money identity then disagree.

What I could not verify: whether `settleHop` re-checks `actor`, `receiver` and `amountUsdc` against the stored hop spec. If it does, the blast radius shrinks to "act as the payer within the offer's terms". The kernel still provides no authentication.
Precondition: no write route is in scope. This is latent until one exists, but the kernel API is the trust boundary and it enforces nothing.
Fix: make `dispatch` accept only an authenticated command type (a branded type produced from a verified session or signature). Never take `actorRef` from the request body. System kinds must be unreachable from the public entry point (separate `dispatchSystem`). Make `expectedActor` mandatory for money step types (absent means deny). Compare identity with the same extractor the adapter uses.

### C-2. Lease expiry races a live executor, `complete()` result is discarded, so a money step can execute twice and the journal can contradict the ledger
Evidence (traced end to end):
1. `pr/dispatch.ts:70,151-155`: default lease is 30 s, with no renewal or heartbeat. `dispatch.ts:229` has no executor timeout. The sweeper default interval is 30 s (`config/env/process-runtime.ts:17-18`).
2. `pr/sweeper.ts:115-138` (leg 2): for any RUNNING row with `leaseUntilMs < now` it calls `journal.reschedule(incrementAttempt)`. It takes no `withProcessLock` and does not check whether the executor in this very process is still running.
3. `db/process-journal-repository.ts:156-197`: `reschedule` only checks `status = RUNNING` and `attempt`. No lease token is compared. The live row flips to PENDING.
4. The original executor (for example `settleHop` waiting on the chain) finishes and calls `journal.complete(DONE)` at `dispatch.ts:241`. `repository.ts:139-153` updates `WHERE status = RUNNING`, matches 0 rows and returns `null`. `dispatch` ignores the return value (also at `:169,205,252,266`) and tells the caller `status: "DONE"`.
5. The next sweep (leg 1) sees a due PENDING row and calls `resumeCommand`. The lock is free and `claim` succeeds. `checks.ts:174-183` derives "done" only from journal DONE rows, and the journal does not say DONE. `LedgerPort.seqFor` is declared (`ports.ts:80`) but never consulted (grep). The adapter runs `settleHop` again (`adapter.ts:227-237`), and no idempotency key derived from `commandId` is passed to the domain.

Outcomes:
- (a) The domain is not idempotent on (shipmentId, hopIndex): double settlement.
- (b) The domain refuses the replay (the adapter header at `adapter.ts:21-24` relies on this): `ShipmentOrderError` becomes journal `FAILED SC_ORDER_GUARD` for a hop that is already settled. Per `instance.ts:86-89` the process becomes FAILED, `verify` is unreachable, and the journal says "failed" while the ledger says "paid".

The same re-execution happens on crash-after-effect and on a transient DB error in `complete` (the throw escapes the lock callback and the row is left RUNNING until the lease expires). No guard handles any of these: `claim` is not involved after step 3, and `complete` is unfenced.
Fix: check `complete`/`reschedule` results and treat `null` as "lost ownership, do not report DONE". Fence `complete` and `reschedule` on `(leaseOwner, leaseUntilMs)`. Renew the lease or set it above a hard executor timeout. Have leg 2 take the instance lock and skip rows this process still holds. Pass `commandId` as the idempotency key into `settleHop`/the executor. Reconcile against the ledger before re-running a money step.

## High

### H-1. Step state is per `stepId`, but the supply-chain workflow is per hop: the gate runs once, and hop ordering/gating is not enforced by the kernel
- `pr/workflows/supply-chain.v1.ts:11-13` says per-hop iterations arrive as per-hop commands against the same step types, with `hopIndex` in the payload (`adapter.ts:80-108`).
- `pr/checks.ts:175-190` marks a step DONE if any DONE row carries that `stepId`, and `instance.ts:84-85` marks the process COMPLETED when each step has one DONE row.
- Consequence A (security): once `handoff` and `gate` are DONE for one hop, `settle` is dependency-satisfied for every `hopIndex`. The only quality gate (`system.gate`) is never evaluated for hops other than the first, and a caller can pick which hop consumes the single `settle` slot. Ordering for the other hops rests entirely on domain guards (`SC_ORDER_GUARD`) that know nothing about the gate. Whoever submits `settle` first (any hop) also blocks the intended hop's settle with `STEP_ALREADY_DONE`.
- Consequence B (function): after the first hop completes, the instance is COMPLETED (`INSTANCE_NOT_ACTIVE`), so hops 1..63 cannot go through the runtime at all.
Fix: key step state by `(stepId, scope)` with the hop in the step identity (instantiate steps per hop in the workflow or add a `scopeKey` to commands and journal rows).

### H-2. Command `kind` is decorative, and there is no cancel or pause
- `pr/dispatch.ts:219-237` routes only on `stepType`. `CompleteStep`, `AcceptHandoff`, `SubmitEvidence`, `CancelProcess`, `RetryStep`, `WakeStep` and `TimeoutStep` all execute the same step. `CancelProcess` (`commands.ts:27`) has no handler anywhere. `ProcessStatus` (`instance.ts:22`) has no CANCELLED.
- Any authorization layer keyed on `kind` (for example "evidence submitters may only SubmitEvidence") is bypassed by sending `SubmitEvidence` with `stepId: "settle"`. Operators have no kill switch for an in-flight money process.
Fix: bind `kind` to allowed `stepType` set(s), implement cancel as a real state transition, and reject mismatches.

### H-3. FAILED semantics are wrong in both directions
- Terminal for the whole instance: `instance.ts:86-89` halts the process when any FAILED row exists and nothing is PENDING/RUNNING. `checks.ts:156` then denies every later command with `INSTANCE_NOT_ACTIVE`, so `RetryStep` and operator recovery are impossible. A pure input error is enough: `adapter.ts:176` returns FAILED `SC_INVALID_PAYLOAD`, `COMMAND_UNPARSABLE` and `LEASE_EXPIRED_MAX_ATTEMPTS` also produce FAILED rows. With `expectedActor` absent or "unconstrained", any caller can kill any process with one malformed command on a ready step.
- Not terminal for the step: `checks.ts:175-177` counts only DONE, so a FAILED settle (for example `SC_DOMAIN_ERROR` thrown after the chain transfer but before the ledger write, `adapter.ts:256-262`) can be re-run by a new `commandId` whenever any unrelated PENDING row keeps the instance ACTIVE (`instance.ts:88`). The kernel treats "FAILED" as "did not happen" without checking the ledger.
Fix: DENY or CANCELLED for validation errors; an explicit FAILED-retryable vs FAILED-terminal split; a per-step terminal marker; reconcile with the ledger before re-run.

### H-4. Idempotency namespace can be squatted or forged, because `dispatch` inserts before validating anything
- `pr/dispatch.ts:116-125` writes a row for any `processInstanceId`/`stepId`/`kind`/`commandId` before instance, actor, schema or step checks. `db/process-journal-store.ts:142-175` only checks lengths.
- `pr/commands.ts:74` accepts a `sys:` id for any kind, and `:148` enforces only the converse (system kind needs `sys:`). The id is never checked against its fields (`systemCommandId(kind, instance, step, occurrence)`). A caller can pre-insert `sys:TimeoutStep:<pid>:<step>:1` (even with a mismatching `processInstanceId`). The runtime's real command with that id then gets `duplicate: true` and `replay()` of the attacker's CANCELLED row, so the legitimate wake or timeout never runs.
- `pr/instance.ts:61-62` `isInitRow` matches on `stepId === "$init" && kind === "StartProcess"` only. It does not check `commandId === init:<pid>` or `status === DONE`, and `getProcess` takes the earliest such row (`:126-128`, `createdAsc`). `STEP_ID_RE` bans `$`, but `dispatch` never runs the regex. An unparsed command with `stepId:"$init"`, `kind:"StartProcess"` for a future shipment-bound pid becomes the "init row", so the real `startProcess` is hijacked: `payload` is a command object, `workflowId` is `undefined`, and the process is bricked.
Fix: `dispatch` must call `parseExecutionCommand` and verify `commandId === systemCommandId(...)` for system kinds; reserve `sys:` and `init:` for the runtime; validate processInstanceId existence before insert; harden `isInitRow`.

### H-5. Fencing is weaker than documented; multi-replica has no guard
- `claim` ownership is `(leaseOwner, leaseUntilMs)` (`repository.ts:122-127`, `store.ts:320-326`). Owners are constant strings (`"dispatch"` at `dispatch.ts:152`, `"sweeper"` at `sweeper.ts:106`), identical on every replica. Two replicas claiming in the same millisecond with the same `leaseMs` both "win" (identical-lease replay returns the row).
- `complete` and `reschedule` carry no token at all (see C-2). A stale executor can complete a row that another runner re-claimed.
- `withProcessLock` is process-local. Across replicas, the read-check-execute sequence (`checks.ts:174-190` then executor) is a TOCTOU: two different `commandId`s on `settle` can both pass `STEP_ALREADY_DONE`. The caveat is documented in comments, but nothing in config or startup refuses or detects more than one runner (`config/env/process-runtime.ts` has only `enabled` and `sweepIntervalMs`).
Fix: unique per-process owner id, random lease nonce as the fencing token, token-checked `complete`/`reschedule`, and `pg_advisory_xact_lock` (or a hard single-runner guard) before money steps are enabled.

### H-6. The adapter trusts payload for every money binding; the kernel contributes no binding
- `offer` takes `client` from the payload and does not require the actor to be that client (`adapter.ts:165-171,177-183`): anyone can create a shipment in a victim's name with attacker-chosen hop receivers and amounts.
- `settle` takes `amountUsdc`, `receiver`, `rail`, `chainId` from the command (`:101-108,227-237`) rather than from the stored hop spec; `chainId` is any positive integer (not tied to the deployment chain). `handoff` forwards `roles` and `evidenceRefs` as raw `z.unknown()` (`:98-99,213-214`).
- `amountUsdc` is `string.min(1).max(32)` with no numeric/decimal-places regex at this boundary (`:68,104`).
All of this is safe only if the unseen domain functions re-derive and enforce everything from ledger state and the authenticated actor. This must be proven by tests that go through the runtime, not assumed.

## Medium

- **M-1. Unauthenticated journal growth and O(n) scans.** Rows up to 64K chars are inserted for any instance id (`dispatch.ts:116`) and for nonexistent instances. Each dispatch does two full-history reads (`instances.get` via `getProcess`, `instance.ts:125`, and `checks.ts:174`); `listByInstance` has no DB-side limit (`repository.ts:234-238`). `listPending` and `listExpiredLeases` load every PENDING/RUNNING row table-wide and filter in JS (`repository.ts:203-205,220-222`); `limit` is applied after loading. A flood of rows against one instance degrades every later command, and the sweeper memory grows with the number of PENDING rows.
- **M-2. Replay ignores the request.** `replay()` (`dispatch.ts:82-106`) returns the stored `result`/`lastError` to whoever presents the `commandId`, without comparing `processInstanceId`, `stepId`, `kind`, `actorRef` or payload. A retry with the same id and different parameters gets `DONE, replayed:true` for the original, so a client can believe hop 1 settled when hop 0 did. Sys ids are fully predictable, so their results are readable. Transient denials (`DEPS_UNSATISFIED`, `WORKFLOW_UNRESOLVED`) are stored as CANCELLED and sticky for that id.
- **M-3. Security-relevant parameters come from the caller.** `ProcessStep` has no config field (`types.ts:146-156`). `system.wait` `until` (`wait.ts:14,32-43`), `system.timeout` `deadline` (`timeout.ts:19,43-56`) and `system.notify` `channel` (`notify.ts:15-18`) are all command payload. A caller can set `until` in the past to skip a cooling-off wait, set a past `deadline` to force the timeout path (`DONE{timedOut:true}`, which downstream steps cannot tell apart), or choose the notify channel. Not used by supply-chain.v1 today.
- **M-4. No executor timeout, no lock timeout, global stall.** A hanging executor holds the instance lock forever (`locks.ts:27-34`, `dispatch.ts:229`), and leg 1 awaits it sequentially (`sweeper.ts:104`), so `_running` stays true (`sweeper.ts:187-196`) and all instances stop being swept. An executor that calls `dispatch` for the same instance deadlocks on its own lock. Leg 1 blocks on a busy instance's lock while other due rows wait (head-of-line).
- **M-5. `startProcess` replay is silent.** With a caller-chosen `processInstanceId` (`instance.ts:146,174`), a duplicate insert is ignored and the recorded init row wins (`:181-196`). Requested `workflowId`, `version`, `context` and `initiator` are not compared, so the first caller pins them, and the second gets `ok:true, replayed:true`. When a second workflow version exists this becomes a downgrade vector for shipment-bound ids. The pid is not validated against `PROCESS_INSTANCE_ID_RE` (a pid the sweeper cannot re-parse can be created).
- **M-6. Registry immutability is per process.** `defs` is an in-memory Map (`registry.ts:41`). `VERSION_CONFLICT` cannot detect a redeploy that changes content under the same version, and the init payload stores no definition hash (`instance.ts:42-47`), so in-flight instances adopt the new definition. `registerDefinition` accepts raw JSON ("first-class import") but does not check that each `stepType` is registered, that it belongs to the definition's `domain`, or that a money step type depends on a gate.
- **M-7. Error text is stored verbatim and served.** `adapter.ts:257-262` stores raw `e.message` (400 chars, control chars not stripped) for any non-`ShipmentOrderError`; `dispatch.ts:235-236` does the same for thrown executor errors; `dispatch.ts:254` stores `outcome.message` unbounded in `result` (a `NotifyPort` returns its outcome untouched, `notify.ts:40`). The ops route returns `result` and `lastError` (`routes/ops/process.ts:109-110`), and `replay()` returns `lastError` to callers. DB, RPC or Circle client errors can carry URLs or request details. For example, the RPC proxy URL embeds `_rpc_token` in a query string; I did not prove any client echoes it. Stack traces are not stored (good).
- **M-8. Exceptions in the check layer strand the row.** Only the executor is wrapped in `try/catch` (`dispatch.ts:227-237`). A throw from `expectedActor`, delegation, consent, policy or the history read (`dispatch.ts:189-199`) leaves the row RUNNING until the lease expires, then re-runs it up to 8 times and finally writes `FAILED`, which halts the instance (H-3).
- **M-9. Gate behaviour.** Absent provider is correctly fail-closed (`gate.ts:34-40`), but supply-chain.v1 ships with the gate as a required step and no provider, so every process stops there permanently (FAILED, H-3) instead of waiting. `HOLD`/`DISPUTED` re-defer forever with no escalation or deadline and no attempt counting (`dispatch.ts:266`, `gate.ts:50-61`). A provider `holdMs` of `NaN` or beyond the Date range throws `RangeError` in `toISOString()` (`gate.ts:53,59`), which becomes `EXECUTOR_ERROR` FAILED.
- **M-10. Volatile journal for money.** `InMemoryJournalStore` (`store.ts:260-409`) is the `DATABASE_ENABLED=false` fallback. A restart drops all dedup state, so replays re-execute. Nothing prevents pairing it with the money adapter. It also stores payload/result by reference.
- **M-11. Sweeper trust and kill-switch defaults.** `startProcessSweeper` starts unless `deps.enabled === false` (`sweeper.ts:178`) and does not consult `PROCESS_RUNTIME_ENABLED`; omitting the flag fails open. The unparsable path claims without the lock and fails the row terminally (`sweeper.ts:89-103`), and it can race a live `dispatch` whose command the sweeper's stricter parser rejects (dispatch accepted it unparsed): the command is killed and the caller sees `IN_FLIGHT`. `resumeCommand` uses `parsed.command.commandId` and never asserts it equals `row.commandId`.

## Nits / Suggestions

- `capabilityGate()` is called with no capability argument (`routes/ops/process.ts:74`). I cannot confirm from the attached code that it requires a specific capability. Any valid operator may read any process (no tenant scoping).
- Feature gate returns the literal "process runtime disabled" (`process.ts:68`). 404-before-auth is correct, but 404 vs 401 reveals whether the flag is on. Harmless.
- `JOURNAL_MAX_PAYLOAD_BYTES` is measured as UTF-16 code units (`store.ts:169`), not bytes. `JSON.stringify` of a BigInt, cycle or function payload throws a raw `TypeError` instead of `JournalStoreError`. Cap `result` size as well.
- `startProcessSweeper`/`stopProcessSweeper`: `_running` is not reset on stop (`sweeper.ts:202-208`). `backoffMs` yields `NaN` for `retryBaseMs=0` and `attempt>1023`, and `BigInt(NaN)` would throw in the repo; unreachable with the cap of 8.
- Normalize 0x addresses (checksum/lowercase) before comparing or passing identities (`checks.ts:93-100`, `adapter.ts:134`).
- `ExecutorPort.domain` and `ProcessStep.policyRefs` are never enforced (`executors.ts:18-28`; policy hashes are not verified). `LedgerPort` and `systemCommandId` are dead code today.
- Sys id delimiter ambiguity: instance ids contain `:` (`proc:<uuid>`), so `sys:Kind:inst:step:occ` is not uniquely decodable for caller-chosen pids.
- `repository.complete` returns the row when a different writer already reached the same terminal status (`repository.ts:151`); it reports success for a transition it did not make. `isUniqueViolation` matches any message containing "unique" or "duplicate" (`repository.ts:23-26`).
- Extra keys in the adapter payload schemas are silently stripped (non-strict `z.object`); consider `.strict()` for money payloads. Verify the zod `record` handling of an own `__proto__` key (unproven).
- `ECHO_BAD`/`bound` is copy-pasted four times; `deps as unknown as Record<string, unknown>` (`dispatch.ts:197,231`) makes `gatePort`/`notifyPort`/`shipment` untyped (a typo fails closed but silently).
- Spurious `IN_FLIGHT` is returned to a synchronous caller when the sweeper wins the claim race on a freshly inserted PENDING row.

## Verified-good

- Dedup anchor: UNIQUE `commandId` + check-then-create + unique-violation retry (`repository.ts:71-94`) is race-correct under READ COMMITTED; a duplicate never reaches the executor (`dispatch.ts:126`).
- `claim` is a status-conditional update followed by re-read (`repository.ts:105-132`), so a lost race returns `null`, not a double claim (within the lease-token caveats above). Terminal states never reopen (`TRANSITIONS`, `store.ts:40-46`; repo updates are status-conditional).
- DENY is journaled as CANCELLED, not FAILED (`dispatch.ts:166-172`), keeping refusals from halting the instance. Check order is deterministic; `COMMAND_STATE` re-reads the claimed row.
- `system.gate` and `system.notify` fail closed when the provider is absent (`gate.ts:34-40`, `notify.ts:33-39`); unresolved executors DENY (`dispatch.ts:219-225`). Executor registry throws on a conflicting registration (`executors.ts:18-28`).
- DAG validator is correct: duplicates, dangling edges, self-loops and multi-node cycles are all reported, recursion depth is bounded by the 256-step cap (`workflow-validation.ts`). Registry canonical compare errs toward conflict (never toward silently accepting different content) because the compared objects are zod-parsed strict objects (`registry.ts:47-58,96-109`).
- `$init` cannot collide with a real workflow step at the schema level (`STEP_ID_RE` bans `$`, `instance.ts:37,65-70` excludes it from done sets).
- Ops route: feature gate runs before auth, auth runs before any lookup, so there is no existence oracle for unauthenticated callers (`process.ts:62-74`). The response omits `payload`/`actorRef`/context. `limit` is clamped to 1..200 and NaN/negative/Infinity are handled (`:89-92`). The journal view is a true tail (`slice(-limit)`).
- Error hygiene: stack traces are never persisted; echoed text is control/format-character stripped and length-bounded in `dispatch`, `checks`, `commands` and the store's `lastError` (`ECHO_BAD`); unknown command kinds get a bounded typed rejection.
- `withProcessLock` is FIFO per instance, cannot propagate a predecessor's rejection (the chained promise only resolves), cleans up its map entry using the correct tail comparison, and does not starve other instances (`locks.ts`).
- Sweeper: running-guard, `unref`, per-row error isolation, terminal handling for unparsable rows (no infinite loop), attempt cap with capped exponential backoff (`2 ** n` overflow clamps to the cap via `Math.min`).
- Config validates the sweep interval eagerly and fails boot on bad values (`config/env/process-runtime.ts:17-28`).
- Kernel purity: no hono/prisma/chain imports in the kernel; money execution is isolated in `adapters/`.
