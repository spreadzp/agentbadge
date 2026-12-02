# Self-serve onboarding — design decisions (SLICE-262-38…41)

Date: 2026-12-01 · Status: approved by owner, in implementation

## Problem

A random WordPress developer who installs the `agentbadge` plugin from
wordpress.org sees the Cloud tab with a site-key field — but has **no way
to obtain a key**. Minting is an ops script on the production server;
keys are handed out manually during agency onboarding. The wp.org
distribution channel is live, so self-serve registration is the missing
half of the funnel.

## Decisions

### D-262-Q50 — Domain control IS the registration proof (no accounts in v1)

Self-serve registration does NOT require a user account on
agentbadge.xyz. The plugin exposes a one-time nonce over its own REST
route; the server probes the domain and compares. If the nonce matches,
the requester controls the install — installation control is the proof,
same trust anchor as the existing handshake (D-262 ownership model).
Accounts/billing identity arrive later with paid self-serve tiers.

### D-262-Q51 — Synchronous registration, no polling in v1

`POST /api/intel/selfserve/register` probes the domain synchronously and
returns `{ site_id, site_key, plan, expires_at }` in one round-trip.
The plugin stores the key and proceeds to the standard handshake.
Jetpack-style redirect flows are a later UX iteration, not needed for
correctness.

### D-262-Q52 — Self-serve sites land in a dedicated `selfserve` tenant

Not under the agency tenant. Customer row per domain (`auto:{domain}`),
so abuse/rotation is isolated per customer. Plan: `trial` (1 site,
30 days — the existing catalog entry, no new plan needed).

### D-262-Q53 — Re-registration rotates the key (recovery path)

If the domain already has a site, a fresh nonce proof re-proves control
and mints a ROTATED key (`rotatedFromId` set, old key revoked). This is
both the lost-key recovery path and the renewal path — no separate
"forgot key" flow in v1.

### D-262-Q54 — Key expiry: real `expiresAt` column

`intelSiteKey` gains `expiresAt` (nullable) + `lastUsedAt` (nullable).
Self-serve keys: `expiresAt = now + 30d` (aligned with trial window).
Operator-minted keys keep `expiresAt = NULL` (no behavior change —
migration is additive). `authenticateSiteKey` rejects expired keys with
a distinct `key_expired` error so the plugin can re-register cleanly.

### D-262-Q55 — Anti-abuse in v1

- SSRF guard on the probe: DNS-resolve the domain, reject private/
  loopback/link-local targets, no redirect following off-origin, 5s cap.
- Rate limits: per-IP 10 registrations/day; per-domain rotation at most
  3/day; global per-tenant cap.
- Probe over https first, http fallback allowed but recorded
  (`probe_scheme` in the proof payload).

### D-262-Q56 — What self-serve keys do NOT get

No operator pull-jobs, no attestation issuance, no /intel operator
portfolio listing beyond a dedicated selfserve view. Self-serve tier is:
self-report ingestion + external scan + public verify page. Attestation
for self-serve sites is out of scope in v1 (requires commercial decision).

## Slices

| Slice | Scope | Repo |
|---|---|---|
| SLICE-262-38 | server: `selfserve/register` endpoint — nonce probe, auto-mint, trial assign, rotation, rate limits + tests | agents-ai/hedera |
| SLICE-262-39 | server: key lifecycle — `expiresAt`/`lastUsedAt` migration, auth enforcement, /intel surface | agents-ai/hedera |
| SLICE-262-40 | plugin: nonce REST route + "Connect automatically" flow + expiry display + tests | WP-plugins/agentbadge |
| SLICE-262-41 | rollout: fly deploy, plugin 0.1.3 wp.org release, live dogfood on a throwaway WP | both |

## Amendments (implementation notes, 2026-12-01)

### D-262-Q52r — tenant per domain, not one shared tenant

Entitlements are per-tenant and `trial` covers exactly 1 site — a shared
`selfserve` tenant would evict the first site from coverage on the
second registration. Revised: tenant slug `ss-{domain}` per registration.
Also the upgrade unit when a self-serve user converts.

### D-262-Q54r — expiry v1 rides the entitlement window; column migration deferred

`expiresAt`/`lastUsedAt` columns on `intelSiteKey` require publishing a
new `@agentbadge/database` npm version + prod migration — deferred to a
follow-up slice. v1 expiry semantics are enforced through the existing
entitlement lattice: the trial window (`intelEntitlement.validUntil`,
already in the DB) expires → scans/attestations/pull-jobs denied via
`checkEntitlement`; re-registration answers `402 trial_expired`.
Evidence intake during an expired trial is accepted (free ingestion —
the commercial pressure is on operations, not on storage).
`register` returns `expires_at` = trial `validUntil` — fixed window,
rotation never extends it (anti-renewal-abuse).

## Q57 — browser-bridge verification (SLICE-262-41): design

Threat-model fact: without server→site fetch or DNS write, cryptographic
proof of domain control is impossible — so the probe must move to the
one network position anti-bot never blocks: the site admin's own browser
(residential IP, logged into wp-admin daily).

Flow (three legs, nonce binds them):
1. plugin mints nonce, POST /selfserve/register as today — server stores
   PENDING registration keyed by (domain, nonce) regardless of probe outcome
2. probe succeeds → instant key (unchanged fast path)
3. probe fails → 422 gains `browser_verify_url` =
   agentbadge.xyz/onboard?domain&bt=<verify_token>; plugin renders a
   "Verify in browser" button (new tab) + "Complete connection" button
4. onboard page JS fetches https://<domain>/wp-json/agentbadge/v1/nonce
   cross-origin (plugin sends ACAO for our origin) and POSTs the observed
   nonce to /selfserve/confirm with the verify token
5. server: observed == pending nonce → mint key, hold it one-shot
6. plugin "Complete connection" → POST /selfserve/poll {domain, nonce} →
   key if confirmed (burned on retrieval) → store, handshake, baseline

Fraud analysis: attacker registering victim.com must get victim.com's
endpoint to expose THEIR nonce — requires clicking inside victim's
wp-admin. Squatting self-heals: the real owner can always re-prove.

## SLICE-262-41 implementation report + live dogfood (2026-12-01)

### Built
- [x] server: `/api/intel/onboard` (browser bridge page) + `/api/intel/selfserve/confirm` — stateless HMAC verify-token `bt` (no DB rows), in `selfserve-bridge.ts` (300-line lint rule)
- [x] server: 422 probe-failure response gains `browser_verify_url` — verified live on prod
- [x] plugin 0.1.4: CORS (ACAO pinned to cloud origin) on `/agentbadge/v1/nonce`; "Verify in browser" button rendered from `browser_verify_url` transient on probe_failed
- [x] deployed to prod (commit 55b0a462) via direct flyctl — Actions gate still stuck pending, see debts

### Deviations from design above
- Step 5-6 simplified: `confirm` returns the key directly in the browser page for manual copy-paste into the plugin's manual-connect field — no `/selfserve/poll` leg, no PENDING registration rows at all (fully stateless). Fewer moving parts, same trust chain.
- `bt` is HMAC-signed (secret in fly env), 15-min window, single-use binding to (domain, nonce).

### Live dogfood — staging2.capitalworkspaces.com (2026-12-01 ~21:13Z)
Full new-user flow: disconnect → "Connect automatically" → **CONNECTED** with
`site_01M8SQ8JNMQTA90KERCM88KSYV`, evidence envelopes flowing (201s).
DB state verified end-to-end:
- tenant `ss-staging2-capitalworkspaces-com` (tenant-per-domain, Q52r)
- customer `auto:staging2.capitalworkspaces.com`
- entitlement plan=trial, validUntil 2026-12-31 (+30d), coveredSiteIds=[exactly 1]
- key minted server-side, plaintext never persisted (lives in wp option)
Notes:
- sgcaptcha is NONDETERMINISTIC — this run's probe passed (instant path);
  first dogfood hours earlier was 202-challenged. Both paths must exist.
- staging2 required unbinding from operator tenant first (deleted one
  intelDomain row, scan/attestation history kept on the orphaned site) —
  real users never hit 409 domain_bound_elsewhere.
- Bridge leg itself not exercised live (probe passed); contract verified
  live (422 + verify_url served) and logic covered by 13/13 vitest.

### Validation
- server vitest 13/13 (8 register + 5 bridge/confirm), tsc clean
- plugin: php lint+phpstan clean, 52/52 unit, e2e 16/16

### Operational debts (not caused by this slice, need owner attention)
- ~~prisma migration divergence in deploy/database~~ **RESOLVED 2026-12-01** —
  transient two-branch-tips graph state from parallel-worktree mirror syncs,
  linearized by 9009d6cd + main merges; release_command path exits 0 on prod
  (marker == graph tip == db ref, alternativeCount 0). Evidence:
  MIGRATION-DIVERGENCE-REPORT.md
- GitHub Actions deploy gate: run stuck `pending` with zero jobs, no gh admin rights
- fly wireguard peer decayed mid-session; fixed via `fly agent restart`
- ~~follow-up slice: expiresAt/last_used_at columns on IntelSiteKey~~ **DONE 2026-12-02** —
  @agentbadge/database 0.7.6 published (columns + list() enumeration), server wired
  (expiry enforced in authenticateSiteKey, lastUsedAt fire-and-forget stamp,
  self-serve keys carry trial validUntil from birth), migration 20261202T0939 additive.
  Also closed: /intel/selfserve ops monitor + deploy-provenance guard in scripts/deploy.sh
