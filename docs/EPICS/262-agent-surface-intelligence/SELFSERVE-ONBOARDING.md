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
