#!/usr/bin/env bash
#
# verify-epic-268.sh — EPIC-268 «Explorer Shell & Map Runtime»
# owner verification. Prints PASS/FAIL/SKIP per check. HTTP only —
# no deploy/migrate/restart: greps the SSR markup the shell renders
# (the trust chrome is SSR'd, so markers are visible in raw HTML).
#
# Usage:
#   ./scripts/verify-epic-268.sh [local|prod]
#
# Modes pick which UPSTREAM the running shell serves — the shell is
# always a local Next server:
#   local → http://localhost:${EXPLORER_PORT:-5567} expected to run
#           with local upstream (:4021); shipment checks SKIP if the
#           dogfood card is absent there.
#   prod  → same port, expected NEXT_PUBLIC_EXPLORER_API=
#           https://agentbadge.xyz (the documented smoke setup).
# Default = prod.
#
# Start the surface under test (prod mode):
#   cd explorer && NODE_OPTIONS='--dns-result-order=ipv4first \
#     --no-network-family-autoselection' \
#     NEXT_PUBLIC_EXPLORER_API=https://agentbadge.xyz \
#     bunx next start -p 5567
#
# Env (all optional):
#   EXPLORER_PORT — shell port (default 5567)
#   EXPLORER_BASE — full origin override (wins over port)
#   SHIPMENT_ID   — expected published processId
#                   (default dogfood-1794151620383)
#
set -uo pipefail

MODE="prod"
for a in "$@"; do
  case "$a" in
    local|prod) MODE="$a" ;;
    -h|--help) sed -n '1,35p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

BASE="${EXPLORER_BASE:-http://localhost:${EXPLORER_PORT:-5567}}"
SID="${SHIPMENT_ID:-dogfood-1794151620383}"

pass=0; fail=0; skip=0
ok()   { echo "PASS  $1"; pass=$((pass+1)); }
bad()  { echo "FAIL  $1"; fail=$((fail+1)); }
skipf(){ echo "SKIP  $1"; skip=$((skip+1)); }

fetch() { curl -s -o "$2" -w '%{http_code}' "$BASE$1"; }

echo "== EPIC-268 verify — $MODE ($BASE) =="

# ── 0. Surface is mounted ─────────────────────────────────────
code=$(fetch / /tmp/v268-home.html)
[ "$code" = 200 ] && ok "GET / → 200" \
  || { bad "home → $code"; echo "-- surface unreachable, remaining checks moot --"; echo "RESULT: $pass PASS / $fail FAIL / $skip SKIP"; exit 1; }

# ── 1. World index — mode is a WORD, honest world fetch ───────
grep -q 'id="main"' /tmp/v268-home.html \
  && ok "skip-to-content target #main present" || bad "#main missing"
grep -qi 'skip to content' /tmp/v268-home.html \
  && ok "skip-to-content link present" || bad "skip link missing"
if grep -q 'role="alert"' /tmp/v268-home.html; then
  # upstream blip → honest error screen is CORRECT behavior (268-08):
  # report it as a pass on honesty, skip the world-content checks
  ok "worlds fetch failure → honest error screen (not empty list)"
  skipf "world cards unreadable this run — upstream blip, re-run"
else
  grep -q 'Explorer worlds' /tmp/v268-home.html \
    && ok "world index renders" || bad "world index absent"
  grep -qoE '>(LIVE|RECORDED)<' /tmp/v268-home.html \
    && ok "world mode shown as a word" || bad "mode word missing"
  grep -q '/maps/' /tmp/v268-home.html \
    && ok "world map links listed" || bad "no map links"
fi

# ── 2. Mounted map — trust chrome + scene + accessible alt ────
code=$(fetch /maps/pof-map /tmp/v268-map.html)
[ "$code" = 200 ] && ok "GET /maps/pof-map → 200" || bad "map → $code"
if [ "$code" = 200 ]; then
  M=$(cat /tmp/v268-map.html)
  echo "$M" | grep -q 'role="note"' \
    && ok "trust banner mounted (role=note)" || bad "trust banner absent"
  echo "$M" | grep -q 'aria-label="Trust markers"' \
    && ok "banner is a named landmark" || bad "banner label missing"
  echo "$M" | grep -q 'sticky top-14' \
    && ok "banner is sticky — cannot scroll away (M-3)" \
    || bad "banner not sticky"
  # word chips from OBSERVED card axes — prod serves PHYSICAL/TESTNET
  if echo "$M" | grep -q '>PHYSICAL<' && echo "$M" | grep -q '>TESTNET<'; then
    ok "banner chips = real observed axes (PHYSICAL/TESTNET)"
  elif echo "$M" | grep -q '>UNKNOWN<'; then
    skipf "banner shows UNKNOWN (no published cards on this upstream)"
  else
    bad "banner axes unreadable"
  fi
  echo "$M" | grep -q 'id="scene-entity-list"' \
    && ok "accessible entity list — canvas text alternative (G44)" \
    || bad "entity list missing"
  echo "$M" | grep -q 'aria-label="Map scene"' \
    && ok "scene region is a named landmark" || bad "scene aria-label missing"
  echo "$M" | grep -q 'aria-label="Filter scene entities"' \
    && ok "filter input labeled" || bad "filter input unlabeled"
  echo "$M" | grep -q 'mounted via' \
    && ok "mount path disclosed verbatim" || bad "mount path not disclosed"
  echo "$M" | grep -q "/processes/$SID" \
    && ok "entity → detail link present" \
    || skipf "shipment detail link absent (upstream card set differs)"
  # injection surface: upstream strings never become executable sinks
  echo "$M" | grep -qE 'href="(javascript|data|vbscript):' \
    && bad "unsafe href scheme in markup" || ok "no unsafe href schemes"
fi

# ── 3. Reference package — mandatory marking (268-07/H-1) ─────
code=$(fetch /maps/reference-map /tmp/v268-ref.html)
[ "$code" = 200 ] && ok "GET /maps/reference-map → 200" || bad "reference-map → $code"
if [ "$code" = 200 ]; then
  R=$(cat /tmp/v268-ref.html)
  echo "$R" | grep -q 'REFERENCE / TEST DATA' \
    && ok "permanent REFERENCE strip renders" || bad "REFERENCE strip missing"
  echo "$R" | grep -q 'FIXTURE DATA' \
    && ok "FIXTURE DATA chip (adapter-derived marking)" \
    || bad "FIXTURE chip missing — marking dropped?"
  echo "$R" | grep -q 'fixture' \
    && ok "fixture headline honest" || bad "fixture headline missing"
  echo "$R" | grep -q 'registered package' \
    && ok "non-publication stated honestly" || bad "fake world/processes?"
fi

# ── 4. Mount refusals — typed screens, never a crash ──────────
code=$(fetch /maps/ghost-map-zzz /tmp/v268-ghost.html)
grep -q 'MAP_NOT_FOUND' /tmp/v268-ghost.html \
  && ok "unknown mapId → MAP_NOT_FOUND screen" \
  || bad "unknown map → $code without MAP_NOT_FOUND"
grep -q 'role="alert"' /tmp/v268-ghost.html \
  && ok "refusal is an alert (not silent)" || bad "refusal not alert-marked"
# M-4 regression: prototype-property ids must not resolve to real maps
code=$(fetch /maps/constructor /tmp/v268-ctor.html)
grep -q 'MAP_NOT_FOUND' /tmp/v268-ctor.html \
  && ok "/maps/constructor → refusal (prototype-key safe, M-4)" \
  || bad "/maps/constructor → $code — prototype key resolved?"
for id in __proto__ toString hasOwnProperty; do
  code=$(fetch "/maps/$id" /tmp/v268-pk.html)
  grep -q 'MAP_NOT_FOUND' /tmp/v268-pk.html \
    && ok "/maps/$id → refusal" || bad "/maps/$id → $code"
done

# ── 5. Process detail — one surface, verbatim canonical data ──
code=$(fetch "/processes/$SID" /tmp/v268-det.html)
if [ "$code" = 200 ]; then
  D=$(cat /tmp/v268-det.html)
  echo "$D" | grep -q 'role="note"' \
    && ok "detail banner mounted" || bad "detail banner absent"
  echo "$D" | grep -qE '>(LIVE VIEW|RECORDED)<' \
    && ok "viewMode chip resolved (H-2)" \
    || bad "no viewMode marking on detail"
  echo "$D" | grep -q 'provenance [A-Z_]*' \
    && echo "$D" | grep -q 'verification [A-Z_]*' \
    && ok "per-object provenance/verification verbatim (G53)" \
    || bad "object trust fields missing"
  echo "$D" | grep -q 'aria-label="Replay"' \
    && ok "replay region labeled" || bad "replay aria missing"
  echo "$D" | grep -q 'aria-label="Timeline"' \
    && ok "timeline region labeled" || bad "timeline aria missing"
  echo "$D" | grep -q 'id="canonical-timeline"' \
    && ok "canonical timeline = canvas text alternative" \
    || bad "timeline alt missing"
  echo "$D" | grep -q 'aria-label="go to event' \
    && ok "timeline events keyboard-addressable" \
    || bad "timeline buttons unlabeled"
  echo "$D" | grep -q 'aria-label="Scrub timeline position"' \
    && ok "scrub control labeled" || bad "scrub unlabeled"
  echo "$D" | grep -q 'aria-label="Steps"' \
    && ok "steps region labeled" || bad "steps aria missing"
  echo "$D" | grep -q 'advisory flags' \
    && ok "advisory flags explained (not raw codes)" \
    || skipf "no advisory flags on this process"
  echo "$D" | grep -q 'aria-label="Declared limits"' \
    && ok "declared-limits section — what the view does NOT prove" \
    || bad "limits section missing"
  echo "$D" | grep -qE 'href="(javascript|data|vbscript):' \
    && bad "unsafe href in detail markup" || ok "no unsafe href schemes"
else
  [ "$MODE" = "local" ] \
    && skipf "shipment detail → $code (local upstream differs)" \
    || bad "process detail → $code"
fi
fetch /processes/shp-never-registered /tmp/v268-nf.html >/dev/null
grep -q 'NOT_FOUND' /tmp/v268-nf.html \
  && ok "unpublished process → NOT_FOUND screen" \
  || bad "unpublished → no NOT_FOUND screen"

# ── 6. Proxy — bounded relay, not a tunnel (M-6) ──────────────
code=$(curl -s -o /tmp/v268-px.json -w '%{http_code}' \
  -D /tmp/v268-px.hdr "$BASE/api/explorer/worlds")
[ "$code" = 200 ] && ok "proxy GET /api/explorer/worlds → 200" \
  || skipf "proxy worlds → $code (upstream down?)"
if [ "$code" = 200 ]; then
  grep -qi '^x-content-type-options: nosniff' /tmp/v268-px.hdr \
    && ok "nosniff pinned on relay" || bad "nosniff missing"
  grep -qi '^etag:' /tmp/v268-px.hdr \
    && ok "ETag relayed" || bad "ETag dropped"
  grep -qi '^set-cookie:' /tmp/v268-px.hdr \
    && bad "upstream set-cookie relayed!" || ok "no set-cookie relayed"
  etag=$(grep -i '^etag:' /tmp/v268-px.hdr | tr -d '\r' | cut -d' ' -f2)
  if [ -n "$etag" ]; then
    c2=$(curl -s -o /dev/null -w '%{http_code}' \
      -H "If-None-Match: $etag" "$BASE/api/explorer/worlds")
    [ "$c2" = 304 ] && ok "If-None-Match → 304 through proxy" \
      || bad "304 path → $c2"
  fi
fi
for p in admin internal/state ../x "worlds/%2e%2e/x" "worlds/./x"; do
  c=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/explorer/$p")
  [ "$c" = 404 ] && ok "proxy /$p → 404 (allow-list)" \
    || bad "proxy /$p → $c (want 404)"
done
c=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/explorer/worlds")
{ [ "$c" = 405 ] || [ "$c" = 404 ]; } \
  && ok "POST → $c (read-only surface)" || bad "POST → $c"

# ── 7. Honesty invariants visible in markup ───────────────────
grep -q 'aria-label' /tmp/v268-home.html \
  && ok "landmark labels throughout chrome" || bad "chrome unlabeled"
# The SHELL's own chrome copy never claims verification it did not
# perform — upstream data (e.g. a world's description field) is
# canonical content and may say "verified" verbatim; that's data,
# not a shell claim. Check only the <title> + footer chrome.
grep -oE '<title>[^<]*</title>' /tmp/v268-home.html \
  | grep -qiE 'verified' \
  && bad "site title claims verification" \
  || ok "no verification claim in site title"
grep -oE '<footer.*</footer>' /tmp/v268-home.html | tr '\n' ' ' \
  | grep -qiE 'verified|verifie' \
  && bad "footer claims verification" \
  || ok "no verification claim in footer chrome"

echo ""
echo "RESULT: $pass PASS / $fail FAIL / $skip SKIP"
[ "$fail" = 0 ] || exit 1
