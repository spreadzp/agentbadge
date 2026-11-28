# SLICE-260-01 Report — Agent Identity & Execution Binding

**Status**: DONE (code) — commit `2455a5b8` on `epic-260-process-demo`;
upstream contract commits `5d94fa4`, `063dda4` in `packages/database`
on branch `epic-260-process-demo` (unpublished). DB package lives in
its own worktree `packages/database-epic-260` so `packages/database`
stays on `main` for the other epics' `deploy.sh` — server links it
via `node_modules/@agentbadge/database` symlink.

**Date**: 2026-11-28 · **MYPROJ-3181**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Domain contracts | `src/server/lib/process-demo/contracts.ts` — zod+types: `AgentIdentity`, `TaskAssignment`, `ExecutionBinding`, `ExecutionState` machine, `EXECUTION_TRANSITIONS`, deterministic `transitionSeq`. |
| Persistence | `packages/database` worktree `packages/database-epic-260` (branch `epic-260-process-demo`): `ProcessDemoAgent/Task/Assignment/Execution` in `contract.prisma`, migration `20261128T0827_process_demo`, dual stores (`process-demo-store.ts` in-mem + `process-demo-repository.ts` Postgres), `Database.processDemo` wiring. Linked via node_modules symlink → `database-epic-260` (no `file:`/`link:` dep — zero drift in `package.json`/`bun.lock`; **pin npm version before merge to prod**). |
| Service | `service.ts` (deps/errors/emit/agents/tasks/rollup/reads), `lifecycle.ts` (atomic assignment+binding, CAS transitions), `rebind.ts` (audited recipient path). |
| Routes | `/admin/process-demo/*` — `routes/process-demo/` (agents, tasks, assignments, executions, transition, recipient); `operatorAuth` + `capabilityGate` (verb-fallback: GET→read, writes→workflow); self-declared `operator` field → 400. |
| Agent onboarding | `scripts/process-demo-onboard-agents.mts` — sponsored EIP-191 register (`/api/v1/agents/register`) + profile bind for **hermes-bot (coder)** + **devin-bot (reviewer)**; secrets persist to gitignored `.data/process-demo-agents.json`. Run pending (needs live server + `PD_OPERATOR_KEY`). |
| Deploy assets | `deploy/database` synced manually (deploy.sh path `../../packages` doesn't resolve from worktree). |
| Audit extension | `REBIND_RECIPIENT` added to `ADMIN_ACTIONS` (finops-store, packages/database `063dda4`). |

## AC matrix

| AC | Evidence |
|---|---|
| Assignment impossible for unregistered agent | `process-demo-01.test.ts` AC-1: 403 `AGENT_NOT_REGISTERED` at profile-register (no platform reg), at assign (no demo profile), and **re-checked** after platform revocation (D-260-9 integrity). |
| Binding has all fields + retrievable by execution_id | AC-2: `GET /admin/process-demo/executions/:id` returns id/taskId/assignmentId/agentId/role/provider/runtime/githubIdentity/assignedWallet/createdAtMs — snapshot never re-fetches profile (profile `updateProfile` proved not to rewrite binding). |
| coder==reviewer → reject | AC-3: same agent second role → 409 `ROLE_CONFLICT`; different agent occupied role → 409 `ROLE_OCCUPIED`; coder+reviewer pair on different agents accepted. |
| Recipient change after RUNNING only via audit | AC-4: `POST …/recipient` writes `AdminAction(REBIND_RECIPIENT)` **before** CAS `rebindRecipient` stamped `recipientChangeAuditId`; terminal → 409 `RECIPIENT_SEALED`; same-wallet → 400. |
| Tests + `bun run gate` green | 19/19 slice tests pass. Gate: `tsc` ✓ `eslint` ✓ (0 errors) `check:openapi` ✓; `vitest run` — **34 pre-existing failures on the branch baseline** (spec schemas, gap-engine goldens, agent-readiness) verified identical on stash-clean tree — unrelated to this slice. |

## Design notes / decisions taken

- **Ledger projection** (D-260-7, canonical replay — no second engine):
  emits only honest canonical-kind mappings — `work_offer`
  (TASK_ASSIGNED), `work_accept` (AGENT_STARTED), `verify`
  pass/fail (EXECUTION_ACCEPTED/REJECTED). `SUBMITTED` emits nothing:
  `deliver` requires a real `deliverableHash` which arrives with S2's
  GH evidence. HOLD/CANCELLED/typed-failures are lifecycle, not
  economic facts (D-260-7 lists no hold events).
- **Deterministic seq**: `iteration*10000 + ord(from)*100 + ord(to)`
  with `iteration` = applied-transition count — HOLD cycles can't
  seq-collapse (`ev:process_demo:{executionId}:{seq}`).
- **State machine**: `ASSIGNED→RUNNING→SUBMITTED→REVIEW→ACCEPTED|REJECTED`
  + HOLD/HOLD_FOR_OPERATOR/CANCELLED + 7 typed failure terminals; CAS
  `applyState` serializes writers; task status rolls up automatically.
- **`assignedWallet` has exactly one writer**: `rebindRecipient`
  requires non-empty `auditId` at the store level (both backends).
- **verifier** is a role in the enum but unpaid platform role in v1
  (D-260-12) — no special-casing needed yet.
- **Idempotency**: assignment `idempotencyKey` replays return the
  original pair; same key + different fields → 409 IDEMPOTENCY_CONFLICT.

## Known gaps / handoff to S2+

- `packages/database` is unpublished — **merge blocker**: pin
  `@agentbadge/database` to published version before merge/deploy.
- Onboarding script not yet run against a live instance (needs
  `PD_OPERATOR_KEY` + REGISTER_SPONSORED on the server).
- `PRE_START_STATES` exported from contracts but unused in v1 service —
  kept for S3/S4's stricter recipient semantics.
- Transitions are operator-driven in v1; provider-driven transitions
  (webhooks/run-status) land in S3 orchestration.

## Files

- `src/server/lib/process-demo/{contracts,service,lifecycle,rebind}.ts`
- `src/server/routes/process-demo/{index,ctx,agents,tasks,executions}.ts`
- `src/server/lib/error-codes.ts` (+7 codes), `src/server/routes/index.ts` (+mount)
- `tests/process-demo/process-demo-01.test.ts` (19 specs)
- `scripts/process-demo-onboard-agents.mts`
- `deploy/database/` (contract + migration + snapshot sync)
- upstream `packages/database`: contract models, stores, repo, `REBIND_RECIPIENT`
