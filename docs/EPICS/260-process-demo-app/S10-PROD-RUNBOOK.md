# SLICE-260-10 — Prod Runbook (Process Demo live run)

Status: **deployed + smoke-verified; live run paused pending operator secrets.**
Deployed: 2026-11-28 · image `deployment-01M8HYANW9JTZDJSC1KKMQG6EC` · app `agent-passport-hedera` (fly.io, fra+ams) · canonical host `https://agentbadge.xyz`.

---

## 1. What's live now

| Check | Result |
|---|---|
| `GET /health` (→ `agentbadge.xyz/health`) | 200 |
| `GET /api/demo/tasks` | 200 `{"tasks":[]}` — empty until onboarding |
| `GET /api/demo/{project,agents,showcase}` | 200 |
| `GET /api/demo/{verified-data,raw-data}` | 402 — x402 payment gate, intended |
| ETag on read model | live (`etag: "pdemo-…"`, `cache-control: public, max-age=0, must-revalidate`) |
| DB migrations | applied at deploy via `release_command` (`prisma db migrate --advance-ref db`) — incl. `20261126T1159_ai_foundation`, `…1259_review_decision_ai_run_ref`, `…1355_webhook_outbox`, `…1943_process_demo_live_role_unique` |
| `@agentbadge/database` | `0.6.62` (npm) — confirmed in build log |

The code came from a 30-commit cherry-pick of `epic-260-process-demo` onto
`deploy-230-prod@2b9f6f3f`, executed in `/tmp/deploy-260-test` (detached HEAD
`a33363ad` + mirror-sync commits). **That stack is not on any branch** — see §7.

## 2. Secrets status — set 2026-11-28

**Live on `agent-passport-hedera`:** `PD_GITHUB_WEBHOOK_SECRET` (generated),
`PD_CI_ALLOWLIST=github-actions[bot]`, `PD_ESCROW_ADDRESS` (`0x497f…f51b69`),
`PD_ESCROW_CHAIN_ID=5042002`, `PD_ESCROW_RPC_URL=rpc.blockdaemon.testnet.arc.io`,
`PD_ESCROW_OPERATOR_KEY` (= testnet escrow deployer `0xcdd2…869d`, funded),
`PD_VERDICT_SIGNER_KEY` (= `ARC_VERDICT_SIGNER_KEY` identity), `PD_DEVIN_TOKEN`,
`PD_HERMES_TOKEN` (shim shared tokens), `CORS_ALLOWED_ORIGINS` (Vercel demo UI).
Generated values kept in `.env.prod` (gitignored) — **not** in this repo file.

**Script-side (never fly secrets):** `PD_OPERATOR_KEY` = the prod admin key —
operatorAuth accepts `X-Admin-Key`/break-glass which carries `read`+`workflow`
caps, enough for every `/admin/process-demo/*` route (verified live: tasks,
agents, reconcile → 200). `PD_BASE_URL=https://agentbadge.xyz`.

**Still open before the live run:**

| Item | Owner | Notes |
|---|---|---|
| Demo repo + `POST /admin/process-demo/repositories` | operator | choose/create the work repo, then register it |
| GitHub webhook on that repo | repo admin | `application/json`, secret = `.env.prod` `PD_GITHUB_WEBHOOK_SECRET`, events: `pull_request`, `pull_request_review`, `check_run`, `check_suite`, `status`, `push`, url `https://agentbadge.xyz/api/process-demo/webhooks/github` |
| `PD_DEVIN_ENDPOINT` / `PD_HERMES_ENDPOINT` | operator | wherever the shim is hosted (§3c) — devin-cli mode needs a host with the `devin` CLI |
| `PD_VERIFIER_ENDPOINT` + `_TOKEN` | optional | absent ⇒ verifier factor `VERIFIER_UNAVAILABLE` → HOLD (honest) |
| `PD_SHOWCASE_TASK_ID` | after onboard | pin the showcase task |
| testnet USDC amount | operator | budget per task (O4 suggests ~100) |

## 3. Provider endpoints — the real contract and the gap

`src/server/lib/process-demo/providers.ts` implements **one** thin REST shape
per provider; env var names are `PD_<NAME>_ENDPOINT` / `PD_<NAME>_TOKEN`
(`hermes`, `devin` are the registered names):

```
POST   {endpoint}/sessions        body=TaskSpec        → {sessionRef, status}
GET    {endpoint}/sessions/{ref}                       → {status, prNumber?, headSha?}
DELETE {endpoint}/sessions/{ref}                       → cancel
status ∈ starting | running | completed | failed | cancelled
```

TaskSpec carries `executionId`, `taskId`, `role`, `repositoryFullName`,
`repositoryId`, `branch` (=`pd/<executionId>` — the only branch the collector
binds), `instructions`, `budget {amount, "USDC"}`, `allowedActions`
(`read_task|branch_work|commit|open_pr`), optional `reworkContext`.

**Neither real runtime speaks this shape natively — the shim in §3c bridges
it.** Without it, `start()` answers `PROVIDER_UNCONFIGURED` → exec →
`AGENT_NOT_STARTED` — honest failure, not a fake success.

### 3a. Devin cloud → shim mapping (reviewer)

Real API (v1, still enabled; v3 is current for orgs):

| PD contract | Devin v1 (`https://api.devin.ai/v1`) |
|---|---|
| `POST /sessions` TaskSpec | `POST /sessions` `{prompt}` — shim renders TaskSpec → prompt markdown (repo, `pd/<execId>` branch, allowed actions, instructions) |
| `{sessionRef}` | `session_id` |
| `GET /sessions/{ref}` | `GET /sessions/{session_id}` |
| `status` | `status_enum`: `working`→`running`, `blocked`→`running`, `finished`→`completed`, `stopped`/`expired`→`cancelled`/`failed` |
| `prNumber`,`headSha` | parse `pull_request.url` (`…/pull/N`) + `structured_output` (if schema configured) |
| `DELETE /sessions/{ref}` | v1 has no cancel — v3 `POST /v3/organizations/{org}/sessions/{id}/archive`, or shim-side best-effort no-op |

Auth: `Authorization: Bearer $DEVIN_API_KEY` (v1 `apk_*`; v3 service-user `cog_*`).
Prompt limit 30,000 chars — plenty for a TaskSpec rendering.

### 3b. Hermes → shim mapping (coder)

`bun run hermes` is this repo's own demo agent — an interactive MCP-client REPL
(`--register` mints a passport, `--interactive` drives registry ops through
stdin). It has **no HTTP session surface and does not consume TaskSpec →
branch → PR**. Options, in increasing cost:

1. **Operator-manual mode** — a tiny shim that on `POST /sessions` records the
   spec and prints it; a human works the task (branch `pd/<execId>`, PR) in a
   terminal; `GET` returns operator-entered status; evidence still comes from
   the GitHub collector (agent claims remain non-evidence by design).
2. **Hermes-driver shim** — spawn `bun run hermes --interactive` per session,
   feed rendered commands to stdin, scrape status. Fragile; REPL commands are
   registry ops, not git work.
3. **Skip hermes** — run both roles on Devin sessions (`PD_DEVIN_ENDPOINT`
   serves both `coder` and `reviewer` role specs). Contract doesn't care which
   runtime a name maps to.

Recommended for the demo: option 3 (or 1). The evidence pipeline never trusts
provider claims anyway — what matters is real branches/PRs/CI on the demo repo.

### 3c. Shim — implemented: `scripts/pd-provider-shim.mts`

One bun script, two modes, file-backed session store
(`.data/pd-provider-shim-<name>.json`, survives restarts):

```bash
# devin role → real Devin v1 API (env DEVIN_API_KEY; optional
# DEVIN_BASE_URL, DEVIN_ORG_ID+DEVIN_V3_TOKEN for archive-on-cancel)
bun scripts/pd-provider-shim.mts --serve --name devin --mode devin \
  --port 5611 --token <shared-secret>

# hermes role → operator-manual: POST prints a task sheet to
# .data/pd-shim-task-<ref>.md; operator advances state by CLI
bun scripts/pd-provider-shim.mts --serve --name hermes --mode manual \
  --port 5610 --token <shared-secret>
bun scripts/pd-provider-shim.mts --name hermes --list
bun scripts/pd-provider-shim.mts --name hermes --status <ref> completed --pr 42 --sha abc123

# server side
fly secrets set PD_DEVIN_ENDPOINT=http://<shim-host>:5611 \
  PD_DEVIN_TOKEN=<shared-secret> PD_HERMES_ENDPOINT=http://<shim-host>:5610 \
  PD_HERMES_TOKEN=<shared-secret>
```

Devin mode maps §3a verbatim: TaskSpec → prompt markdown (branch rules +
budget + rework context), `session_id`→`sessionRef`, `status_enum`→phase
(`blocked`→running, `finished`→completed, `expired`/suspend→cancelled),
`pr_number`/`head_sha` from Devin `structured_output` (schema passed at
create) with a `pull_request_url` fallback parse. v1 has no cancel →
best-effort stop-message, or v3 archive when `DEVIN_ORG_ID`+`DEVIN_V3_TOKEN`
set. Sessions poll lazily (GET refreshes state; the server's sweep drives
timing). `--token` unset ⇒ no auth check — local dev only, warning printed.

Smoked locally: manual POST→GET→`--status`→DELETE + 401 + 400 on malformed
spec; devin mode fails honestly without `DEVIN_API_KEY`.

## 4. Onboard sequence (once secrets + shim exist)

```bash
# 1. fly secrets (see §2) — include PD_CI_ALLOWLIST or every verdict HOLDs
fly secrets set -a agent-passport-hedera PD_OPERATOR_KEY=… PD_GITHUB_WEBHOOK_SECRET=… …

# 2. GitHub webhook → https://agentbadge.xyz/api/process-demo/webhooks/github

# 3. Onboard the two agents (registers + writes .data/process-demo-agents.json)
PD_OPERATOR_KEY=opk_… PD_BASE_URL=https://agentbadge.xyz \
  bun scripts/process-demo-onboard-agents.mts

# 4. Create + fund the showcase task (operator routes), then:
fly secrets set -a agent-passport-hedera PD_SHOWCASE_TASK_ID=<taskId>

# 5. Probe verify (operator-authed)
curl -H "authorization: Bearer $PD_OPERATOR_KEY" \
  https://agentbadge.xyz/api/process-demo/tasks/<id>/executions
# public read model should then show the task + live status axes:
curl https://agentbadge.xyz/api/demo/tasks
```

## 5. Escrow / funds

- TaskEscrow proxy `0x497f496b838065b368f53ef1918910c498f51b69`, Arc testnet
  (chainId 5042002) — `deployments/arc-testnet-v2.json`.
- Funding posts real testnet USDC deposits — needs a funded operator EOA +
  testnet USDC budget (decision on amount is operator-side).
- Settlement holds are **idempotent via obligation slots**; a foreign
  `deterministic jobRef` hold is rejected at `fundTask`/`settleOne` (S8 C2).

## 6. Prod footguns learned this deploy

- `scripts/deploy.sh` re-syncs `deploy/database/` from `../../packages/database`
  **when that path resolves**. From the worktree layout it silently skips;
  from a full checkout it would sync *main's* contract — which until EPIC-260
  merges **lacks every ProcessDemo model**. Deploy from the committed mirror
  (as done here) or make sure the DB package checkout is the 0.6.62+ tree.
- `fly.toml` redirects `agent-passport-hedera.fly.dev` → `agentbadge.xyz`
  (301). Smoke against the canonical host.
- First requests right after a rolling update can hit
  `Connection terminated unexpectedly` (500) while machines re-establish PG
  connections — retry before diagnosing.
- `verified-data`/`raw-data` returning **402** is the x402 gate, not an error.
- **Arc testnet write quirk**: `eth_sendRawTransaction` frequently answers
  `already known` / `NonceTooLow` while the tx actually lands in the mempool.
  Every write path must treat the chain state (receipt/hold) as truth, not
  the RPC response. Cost us two ops: `deposit`/`approveRelease`/`release`
  broadcast fine but the adapter threw before capturing txHash → obligation
  rows sat `PENDING`/`PENDING_ON_CHAIN` while the holds were really
  `released`. Cosmetic lag; reconciler sees chain truth.
- **Registration JSON is machine-local**: `agent-registrations.json` lives in
  process cwd `.data/` — wiped on every rolling restart/secrets change AND
  per-machine (2 machines = split-brain). Re-seed via `fly ssh console`
  after any restart before assigning agents.
- `holds()` on the Arc TaskEscrow proxy decodes as a bare positional tuple —
  named-prop access (`h.amount`) is undefined. Fixed in
  `settlement-adapters.ts` (named ?? indexed), deployed `f681c5ee`.

## 7. Git state — action needed

- Prod runs detached-HEAD build `a33363ad` = `deploy-230-prod` + 29 epic picks
  + mirror/package syncs + regen'd `openapi.yaml` (in `/tmp/deploy-260-test`).
- To make prod reproducible, the stack must land on a branch: FF-push to
  `deploy-230-prod` (updates the prod branch — operator decision) or a new
  `deploy-260-prod`. Until then, `/tmp/deploy-260-test` is the only record.
- Server epic branch `epic-260-process-demo` is already at `8cb837ac` (pin
  0.6.62); DB repo `packages/database-epic-260` is tagged-released as 0.6.62.

## 8. Rollback

```
fly deploy -a agent-passport-hedera --image registry.fly.io/agent-passport-hedera:deployment-01M8HMVYE55GDCKBB1CJKFQ1J0
```

Migrations are additive (new tables/indexes only) — no rollback needed on the
DB side; rolled-back code simply stops reading the new tables.
