# SLICE-260-02 Report — GitHub Integration & Evidence

**Status**: DONE (code) — server commits `07467b16` (deploy mirror +
ctx/index wiring) + `11a68af4` (lib/routes/tests) on
`epic-260-process-demo`; upstream commits `599e719` (contract+stores)
+ `1976817` (migration + evidence impls) in
`packages/database-epic-260` (same branch, unpublished).

**Date**: 2026-11-28 · **MYPROJ-3182**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| GH App allowlist | `ProcessDemoGhRepository` — numeric GH `repositoryId` (survives renames) + owner/name/defaultBranch; upsert + CAS status flip; `repositories` store both backends. |
| Webhook collector | `POST /webhooks/github` — OUTSIDE `/admin` (no operatorAuth; authenticity IS `X-Hub-Signature-256` HMAC-sha256 over raw bytes, constant-time compare). 1 MiB byte-counting body cap (Content-Length never trusted). Unconfigured `PD_GITHUB_WEBHOOK_SECRET` → 503 honest surface-absent; bad sig → 401 before any row exists. |
| Delivery dedupe | `ProcessDemoGhDelivery` — insertOnce on `deliveryId` (X-GitHub-Delivery); settled redelivery → `duplicate` no-op; unsettled redelivery reprocesses (evidence dedupe makes it safe, G30). Outcome ledger: `recorded|duplicate|repo_missing|repo_not_allowed|ignored_unsupported|error`. |
| Normalization | `github/{envelope,normalize,normalize-rows}` — bounded zod envelopes → `COMMIT_CREATED / PULL_REQUEST_OPENED / REVIEW_SUBMITTED / CI_STARTED / CI_COMPLETED`; deterministic dedupeKey per logical fact. Action probe answers `ignored_unsupported` BEFORE full parse (unknown GH actions never surface as errors); `ping` acknowledged, never evidence. Structural fields only — no title/body/comment text (D-260-20.4). |
| Binding | `github/binding.ts` — trust order: `pd/<executionId>` branch marker verified against a live execution → PR link (check_run inherits bound PR) → `commit_sha` (a CI row on SHA X is evidence ABOUT that commit — content-addressed, not claimable). Each row records `boundVia`. `actorMatch` = actorLogin === bound githubIdentity — accountability link, not authorship proof (D-260-6). |
| Evidence layer | `ProcessDemoEvidence` — dedupeKey-unique rows `{kind, repositoryId, taskId?, executionId?, agentId?, prNumber?, commitSha, actorLogin, actorMatch, url, occurredAtMs, deliveryId, payloadHash, payload}` — writes to evidence store, NOT the econ ledger (D-260-3). |
| SubmissionSnapshot | `ProcessDemoSubmissionSnapshot` — immutable `{task_id, execution_id, iteration, pr_number, head_sha, base_sha, submitted_at}` pin per iteration; no overwrite (insertOnce + unique `executionId+iteration`). `submissions.ts` service: pin → retro-bind evidence (PR/SHA → snapshot) → SUBMITTED transition → `deliver` econ emit with pinned head_sha as `deliverableHash` (S1's deferred emit — now honest). |
| Routes | `/admin/process-demo/repositories[+status]` allowlist CRUD, `/admin/process-demo/github/deliveries` audit log, `/admin/process-demo/executions/:id/{submissions,evidence}`, `/admin/process-demo/tasks/:id/{submissions,evidence}` — operatorAuth + capabilityGate; self-declared `operator` → 400. |
| DB | `packages/database-epic-260`: contract + migration `20261128T1022_process_demo_gh_evidence`; `process-demo-evidence-{store,repository}` dual impls (`insertOnce`, `listByPr`, `listByCommitSha`, `bindToExecution`). |

## AC matrix

| AC | Evidence |
|---|---|
| Webhook с невалидной подписью → reject; повторная доставка → no-op | `process-demo-02-webhook.test.ts` AC-1: bad/missing sig → 401, no rows; missing delivery/event headers → 400; unconfigured secret → 503. AC-4: same deliveryId → `duplicate`, 1 delivery + 1 evidence row; same fact under NEW deliveryId → `evidenceDeduped:1` dedupeKey path. |
| Snapshot: pinned head/base SHA, no overwrite | `process-demo-02-submissions.test.ts`: snapshot carries pr/head/base/iteration; second pin same iteration → 409 `SNAPSHOT_EXISTS`; bound evidence never re-points after pin. |
| Каждый артефакт несёт execution/task/commit привязку | AC-3: push→2×COMMIT_CREATED, check_run→CI_STARTED+CI_COMPLETED (`boundVia:pr_link`), review→REVIEW_SUBMITTED, status→CI_COMPLETED (`boundVia:commit_sha`) — all bound to exec with task/agent; unbound rows stay recorded but `executionId:null` (never guessed). |
| Репозиторий вне allowlist → reject | AC-2: unlisted repo → `repo_not_allowed`, no evidence; disabled repo → same; repo-less body → `repo_missing`. |
| Тесты + `bun run gate` зелёные | 40/40 process-demo specs green (21 new). Gate: `tsc` ✓ `eslint` ✓ `check:openapi` ✓; `vitest run` — 35 failures = branch baseline (spec/gap-engine/agent-readiness), zero in process-demo. |

## Open questions resolved

- **O6 — GH App permission matrix** (webhook-only collector, no API calls):
  Metadata (mandatory), **Contents: Read**, **Pull requests: Read**,
  **Checks: Read**, **Commit statuses: Read** — zero write scopes.
  Subscribed events: `push`, `pull_request`, `pull_request_review`,
  `check_run`, `status`. Installation: dedicated demo repo only (O2).
  API-fallback sync (if ever needed) fits inside Contents:Read.
- **O7 — collector mode**: online webhooks (`POST /webhooks/github`)
  over controlled sync — push-based, HMAC-authentic at the edge,
  delivery-deduped; no App-API credential path needed. Intake is
  testable offline via the same HMAC verifier (test suite signs with
  the real secret path).

## Design notes / decisions taken

- **Normalize gate before allowlist**: ignored events and unparseable
  bodies settle without a repository lookup — an ignored event owes
  no repo resolution, and a malformed payload's `repository` field is
  untrustworthy anyway.
- **`commit_sha` binding is honest, not claimable**: SHA is
  content-addressed — CI on SHA X pertains to whoever produced SHA X.
  Accountability nuance lives in `actorMatch`, not in the bind.
- **Retro-bind on pin**: `bindToExecution` updates only rows where
  `executionId IS NULL` for the pinned PR+SHAs — first writer wins,
  snapshots never re-point evidence.
- **`deliver` emit deferred from S1 now lands**: snapshot pin emits
  econ `deliver` with `deliverableHash=sha256(head_sha)` — the pinned
  artifact hash, not a placeholder.
- **No `pull_request_target`**: only `pull_request`/`check_run`/
  `status` event types — no privileged-context triggers on external
  code (D-260-20 landmine).

## Known gaps / handoff to S3+

- `PD_GITHUB_WEBHOOK_SECRET` env wiring: `ctx.webhookSecret()` reads
  env at request time — set it before exposing the intake publicly.
- Live GH App registration + demo-repo webhook subscription pending
  (O4 remainder: task set, role split, ~100 USDC testnet budget).
- `listByCommitSha` has no dedicated DB index — fine at demo scale
  (bounded repo, hundreds of rows); index it if evidence grows.
- Orphan order: a `status`/`check_run` arriving BEFORE the PR/push
  that binds its SHA stays unbound (first writer wins is one-way) —
  acceptable for v1; a rebind sweep could land in S4.
- `@agentbadge/database` unpublished — same merge blocker as S1.

## Files

- `src/server/lib/process-demo/github/{sign,envelope,normalize,normalize-rows,binding,collector}.ts`
- `src/server/lib/process-demo/{evidence-contracts,submissions}.ts`
- `src/server/routes/process-demo/{github,submissions}.ts`, `ctx.ts`, `index.ts`
- `tests/process-demo/process-demo-02-{webhook,submissions}.test.ts` (21 specs)
- `deploy/database/` (contract + migration `20261128T1022_process_demo_gh_evidence` + snapshot sync)
- upstream `packages/database`: 4 models, dual stores, `listByCommitSha`
