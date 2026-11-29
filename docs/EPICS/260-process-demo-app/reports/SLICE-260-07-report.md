# SLICE-260-07 Report — Next.js Public Demo UI

**Status**: DONE — app repo commits `94da7ed` + `1383b1b` + `d1ad5e0`
in `../agentbadge-demo` (separate public-repo track per O2 — not part
of the server monorepo); **deployed publicly at
`https://agentbadge-demo.vercel.app`** (Vercel Free, verified
end-to-end 2026-11-28); server-side CORS commit `97ec1ec6` on
`epic-260-process-demo`. No DB changes.

**Date**: 2026-11-28 · **MYPROJ-3187**

## Delivered

| Deliverable (slice) | Implementation |
|---|---|
| Standalone Next.js app | `agentbadge-demo` — Next 16.4.6 + React 19 + Tailwind 4, App Router, own git repo (separate public repo per O2; Vercel deploy direct). `dev`/`start` on **port 5566** — never :3000. |
| Reads ONLY the public API | Single env `NEXT_PUBLIC_DEMO_API` (anonymous GETs to `/api/demo/*`); zero server keys/private env; contract mirrored consumer-side as zod schemas (`lib/contract.ts`) — a parse failure surfaces as a visible contract-drift error, not a silent partial render. |
| Polling contract | `useDemoPoll` refetches on server-declared `meta.pollAfterSeconds` (5s), sends `If-None-Match` → 304 keeps the snapshot; pauses when `document.hidden` — honest freshness, never fake. SSR initial snapshot per page (Suspense-streamed, `cache:"no-store"`) then client polling takes over. |
| Showcase default page | `/` renders `/api/demo/showcase` — pinned canonical run or honest "latest task (no pin)" fallback; empty project → explicit empty state. |
| Project overview (level 1) | `/project` — counters (tasks / settled / actual paid / tokens used) + `Estimate | Actual | Tokens | Delta` table where delta carries "reporting variance · payout unchanged" explanation; escrowed/pending/refunded/settled strip. |
| Task detail (level 2) | `/` and `/tasks/[id]` share `TaskDetail`: three-axis status strip (execution/verification/settlement — never collapsed), ledger timeline, verification section (judged snapshot iter+sha, factor grid, signed-verdict line), economics card, obligations table, provenance cards, deep-JSON (technical mode). |
| Rework loop | Ledger entries carry `i1`/`i2` iteration badges; the `rework` entry draws an authored return-loop glyph + "iteration N begins"; the new submission visibly repeats with the NEW sha (`PR #41 @ 9f8e7d6c` after `a1b2c3d4`). |
| Payment panel | Per-role obligations (amount/condition/matrix-status/escrowState) + deposit/release/reclaim tx links → `testnet.arcscan.app`; unmet legs (`CONDITION_NOT_MET`) stay visibly unpaid. |
| Economics UI | `EconomicsCard` renders payment (USDC) and resource (tokens) economies side-by-side with an explicit "never summed" footnote; cached/reasoning categories shown but labeled outside budget basis; `deltaPct:"N/A"` → "no estimate baseline". |
| Provenance cards | Per execution: agentId (eip155 ref), github identity (linked), provider, runtime, bound payout wallet, state — with the honest disclaimer that a GitHub account ≠ agent identity (D-260-9, no authorship claims). |
| Agents surface | `/agents` — provenance cards + honest earnings split `settled / pending / refunded` (CONFIRMED only), executions list with per-state chips. |
| Story/Technical modes (r1) | `ModeProvider` + localStorage persist; story = plain-language explainers, technical = raw projection JSON blocks per section. |
| Rate-limit visibility | `x-ratelimit-*` triplet exposed via CORS (server `97ec1ec6`) + `If-None-Match` allowed through preflight; the PollBadge shows live/error state + snapshot timestamp. |
| SSR/ISR + mobile | Next 16 `cacheComponents` — partial prerender: static shell (nav/branding) + Suspense-streamed live data; responsive single-column at 390px verified by screenshot. |

## Fixture API (dev tooling)

`fixture/server.mjs` (bun, :5567) + `fixture/data.mjs` — serves
contract-shaped `/api/demo/*` JSON for standalone dev and screenshots:
same `{meta,...payload}` envelope, same ETag/304 semantics, same CORS
surface. Two-task canonical run exercising rework loop, signed
verdict, partial settlement, budget signal, two agents. NOT a mock of
business logic — a replayed projection.

## AC matrix

| AC | Evidence |
|---|---|
| Работает ТОЛЬКО на публичном API | all data paths go through `lib/api.ts` → `/api/demo/*`; `.env.example` has exactly one public var; no server imports (zod contract mirrored, not imported) |
| Rework видна как петля; новый submission = новый SHA | screenshot `s7-showcase-desktop-final.png`: rework entry with return glyph + "iteration 2 begins", i1/i2 badges, second submission `9f8e7d6c` vs first `a1b2c3d4` |
| Tokens и USDC раздельно; "+15% over" не меняет выплату | EconomicsCard two-column split + footnote; delta column shows `% vs frozen estimate — reporting variance · payout unchanged` |
| Денежные цифры трассируются до tx | PaymentPanel deposit/release/reclaim links → arcscan; amounts render only CONFIRMED legs; aggregate strip = server-computed totals (reconcile endpoint = machine check) |
| Vercel-ready, публичная страница, gate зелёный | `next build` ✓ (partial prerender all data pages), `tsc --noEmit` ✓, `eslint .` ✓ — app gate script `bun run gate`; **deployed publicly at agentbadge-demo.vercel.app — all routes 200, SSR data, ETag/304 verified** |
| Mobile-friendly | 390px screenshot verified — single column, ledger readable |

## Public deploy (Vercel Free)

- URL: **https://agentbadge-demo.vercel.app** — `/`, `/project`,
  `/tasks/[id]`, `/agents` all 200 with SSR data; `/api/demo/*` returns
  the contract projection with ETag + `must-revalidate`;
  If-None-Match → 304.
- **Self-contained mode**: with no public API origin available yet,
  `app/api/demo/[...path]/route.ts` serves the same fixture projection
  the dev server does — `fixture/handler.mjs` is the single routing
  table for both. `.env.production` sets `NEXT_PUBLIC_DEMO_API=`
  (empty = same origin); flipping it to the live API origin in Vercel
  project env repoints the whole app with zero code changes.
- **Bug found by live verification**: SSR self-fetch via
  `https://VERCEL_URL` hit preview-protection HTML on the immutable
  deployment URL (`Unexpected token '<'` — the honest error boundary
  rendered instead of a broken page). Fixed by resolving the relative
  base from the inbound Host/X-Forwarded-* headers
  (`lib/api-server.ts`); `next/headers` forced a split from the
  client-reachable `lib/api.ts`.
- Deployment URL `agentbadge-demo-o09573c58-spreads-projects.vercel.app`;
  prod alias `agentbadge-demo.vercel.app`. Vercel CLI user `spread`,
  project `agentbadge-demo`.

## Server-side change (this slice)

- `src/server/middleware/cors.ts` — `If-None-Match` added to allowed
  headers (browser preflight for the ETag revalidation poll) and
  `ETag, X-RateLimit-{Limit,Remaining,Reset}` added to exposed headers
  (the poller can't read them cross-origin otherwise). Commit
  `97ec1ec6`.

## Design decisions

- **"Evidence ledger" world (pinned: dark technical terminal)** —
  near-black warm ground, hairline ledger rules, Geist Mono for every
  datum, small-caps mono labels, status dots; accents carry meaning
  only (ok/warn/bad/link). Direction contract recorded as the root
  HTML comment in `app/layout.tsx`; DESIGN.md documents the shipped
  system. Detector pass: one advisory (grid backdrop) — fixed by
  replacing the tiled grid with a quiet radial field.
- **Contract mirror over import** — the app copies the whitelist
  schemas (separate repo can't import server internals); drift = a
  loud parse error, which matches the "minimal consumer" reference
  intent better than silent tolerance.
- **Suspense streaming, not force-dynamic** — Next 16 removed the
  route segment config; uncached fetch inside `<Suspense>` streams at
  request time and the static shell ships instantly.
- **Poll honesty** — `document.hidden` pauses polling rather than
  pretending freshness; last-good snapshot persists on poll error
  with a visible error state.

## Known gaps / handoff to S8+

- The deployed page currently serves the **fixture projection** — it
  proves the full UI contract publicly but is not live server data.
  To go live: point the public API origin at the server + set
  `NEXT_PUBLIC_DEMO_API=https://<api-origin>` in Vercel env and
  `CORS_ALLOWED_ORIGINS=https://agentbadge-demo.vercel.app` on the
  API side (wildcard `*` is the dev default).
- No OG/social images, no favicon beyond the scaffold default.
- Showcase pin is operator-side (`PD_SHOWCASE_TASK_ID`) — no public
  pin-management surface (intentional).
- Agents page doesn't show "unassigned" agents — projection-derived
  (documented in S6).
- Fixture is dev tooling — prod verification (S10) runs against the
  real server with real data.

## Files

- App repo `agentbadge-demo/`: `app/{layout,page,error,not-found,
  project/page,tasks/[id]/page,agents/page}.tsx`, `components/*`
  (mode, poll, chrome, status-axes, timeline, payment-panel,
  economics-card, provenance-card, project-view, agents-view,
  task-view, json-block, loading), `lib/{contract,api,format}.ts`,
  `fixture/{server,data}.mjs`, `DESIGN.md`, `.env.example`
- Server repo: `src/server/middleware/cors.ts` (4 lines)
- Screenshots (worktree, untracked): `s7-showcase-desktop-final.png`,
  `s7-project-desktop.png`, `s7-agents-desktop.png`,
  `s7-showcase-mobile.png`
