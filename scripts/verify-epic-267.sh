#!/usr/bin/env bash
#
# verify-epic-267.sh — EPIC-267 «Explorer Data Contract & Public API»
# owner verification. Prints PASS/FAIL/SKIP per check. HTTP only —
# no deploy/migrate/restart.
#
# Usage:
#   ./scripts/verify-epic-267.sh [local|prod]
#
# Modes: local → http://localhost:4021 (dev server + local Postgres),
# prod → https://agentbadge.xyz. Default = prod.
#
# Local-mode prerequisites (prod serves the real data already):
#   SC_DOGFOOD_DB=1 bun scripts/supply-chain-dogfood.mts --dry-run \
#     --shipment-id=dogfood-1794151620383
# writes the canonical shipment events into the DATABASE_URL-backed
# ledger — same sourceId the curated registry publishes.
# The demo-task check is prod-only: PD_SHOWCASE_TASK_ID lives in the
# prod demo DB; locally it reports SKIP (not FAIL).
#
# Env (all optional):
#   PROBE_LOCAL_PORT — dev-server port for local mode (default 4021)
#   SHIPMENT_ID      — expected shipment processId
#                      (default dogfood-1794151620383)
#   DEMO_TASK_ID     — expected process-demo-task processId
#                      (default 10d70100-85f7-4ad2-a042-22cc65c36c18)
#
set -uo pipefail

MODE="prod"
for a in "$@"; do
  case "$a" in
    local|prod) MODE="$a" ;;
    -h|--help) sed -n '1,26p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ "$MODE" = "local" ]; then BASE="http://localhost:${PROBE_LOCAL_PORT:-4021}";
else BASE="https://agentbadge.xyz"; fi
API="$BASE/api/explorer"
SID="${SHIPMENT_ID:-dogfood-1794151620383}"
DID="${DEMO_TASK_ID:-10d70100-85f7-4ad2-a042-22cc65c36c18}"

pass=0; fail=0; skip=0
ok()   { echo "PASS  $1"; pass=$((pass+1)); }
bad()  { echo "FAIL  $1"; fail=$((fail+1)); }
skipf(){ echo "SKIP  $1"; skip=$((skip+1)); }

jsonget() { python3 -c "import json,sys
d=json.loads(sys.argv[1])
cur=d
for s in sys.argv[2].split('.'):
    m=s.rstrip(']').split('[')
    cur=cur.get(m[0]) if isinstance(cur,dict) else None
    if len(m)>1 and cur is not None: cur=cur[int(m[1])] if isinstance(cur,list) else None
    if cur is None: break
print('' if cur is None else (json.dumps(cur) if isinstance(cur,(dict,list)) else cur))" "$1" "$2"; }

# Forbidden-key whitelist scan (D-266-10 / AUDIT-267-05): none of the
# private-source fields may appear as a KEY anywhere in a response.
FORBIDDEN='"uri"|"jobId"|"correlationId"|"escrowState"|"sessionRef"|"operatorNote"|"payload"|"internalRef"'

echo "== EPIC-267 verify — $MODE ($BASE) =="

# ── 0. Surface is mounted ─────────────────────────────────────
code=$(curl -s -o /tmp/v267-worlds.json -w '%{http_code}' "$API/worlds")
[ "$code" = 200 ] && ok "GET /api/explorer/worlds → 200" \
  || bad "worlds → $code (want 200; 404 = surface not deployed)"
[ "$code" != 200 ] && { echo "-- surface unreachable, remaining checks moot --"; echo "RESULT: $pass PASS / $fail FAIL / $skip SKIP"; exit 1; }

# ── 1. Worlds (config read, registry snapshot) ────────────────
W=$(cat /tmp/v267-worlds.json)
n=$(jsonget "$W" "worlds" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
[ "${n:-0}" -ge 1 ] && ok "worlds non-empty ($n)" || bad "worlds empty"
lw=$(jsonget "$W" "worlds[0].worldViewId")
[ "$lw" = "live-world" ] && ok "live-world present" || bad "worldViewId=$lw"
sv=$(jsonget "$W" "snapshot.snapshotVersion")
[ "${sv:0:9}" = "registry:" ] && ok "worlds snapshot = registry:<hash>" \
  || bad "worlds snapshotVersion=$sv (want registry:*)"

code=$(curl -s -o /tmp/v267-world.json -w '%{http_code}' "$API/worlds/live-world")
[ "$code" = 200 ] && ok "GET /worlds/live-world → 200" || bad "world detail → $code"

# ── 2. Map descriptors ────────────────────────────────────────
code=$(curl -s -o /tmp/v267-map.json -w '%{http_code}' "$API/maps/pof-map")
[ "$code" = 200 ] && ok "GET /maps/pof-map → 200" || bad "map → $code"
M=$(cat /tmp/v267-map.json)
sst=$(jsonget "$M" "map.servedSourceTypes")
echo "$sst" | grep -q "shipment" && ok "pof-map serves shipment source" \
  || bad "servedSourceTypes=$sst"
cst=$(jsonget "$M" "map.coordinateSpace.type")
[ "$cst" = "SCHEMATIC" ] && ok "coordinateSpace SCHEMATIC (v1)" || bad "coordinateSpace=$cst"

# ── 3. Published processes list (the curated allowlist) ───────
code=$(curl -s -o /tmp/v267-procs.json -w '%{http_code}' "$API/maps/pof-map/processes")
P=$(cat /tmp/v267-procs.json)
if [ "$code" = 200 ]; then
  echo "$P" | python3 -c "import json,sys;d=json.load(sys.stdin);print(any(p.get('processId')=='$SID' for p in d.get('processes',[])))" \
    | grep -q True && ok "shipment card in published list" || bad "shipment card absent from list"
else
  # EMPTY_WORLD / NO_PUBLIC_PROCESSES are legal 200-level states, not 4xx
  bad "map processes → $code"
fi

# ── 4. Real shipment detail — gate r3 ─────────────────────────
code=$(curl -s -o /tmp/v267-detail.json -w '%{http_code}' "$API/processes/$SID")
D=$(cat /tmp/v267-detail.json)
[ "$code" = 200 ] && ok "GET /processes/$SID → 200" || bad "detail → $code"
if [ "$code" = 200 ]; then
  [ "$(jsonget "$D" "process.reality")" = "PHYSICAL" ] && ok "reality=PHYSICAL" \
    || bad "reality=$(jsonget "$D" "process.reality")"
  [ "$(jsonget "$D" "process.environment")" = "TESTNET" ] && ok "environment=TESTNET" \
    || bad "environment=$(jsonget "$D" "process.environment")"
  st=$(jsonget "$D" "process.status"); [ -n "$st" ] && ok "status verbatim=$st" || bad "status empty"
  tl=$(jsonget "$D" "process.timeline" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
  [ "${tl:-0}" -ge 1 ] && ok "timeline non-empty ($tl entries)" || bad "timeline empty"
  sp=$(jsonget "$D" "process.steps" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
  [ "${sp:-0}" -ge 1 ] && ok "steps non-empty ($sp hops)" || bad "steps empty"
  ps=$(jsonget "$D" "process.trust.provenanceStatus")
  vs=$(jsonget "$D" "process.trust.verificationStatus")
  [ -n "$ps" ] && [ -n "$vs" ] && ok "trust typed ($ps/$vs)" || bad "trust fields missing"
  sv=$(jsonget "$D" "snapshot.snapshotVersion")
  echo "$sv" | grep -qE "^ledger:[0-9]+$" && ok "snapshot ledger:<W> ($sv)" || bad "snapshotVersion=$sv"
  cs=$(jsonget "$D" "snapshot.consistency")
  [ "$cs" = "CONSISTENT" ] && ok "consistency=$cs" || bad "consistency=$cs"
  ats=$(jsonget "$D" "snapshot.appliedThroughSeq")
  [ -n "$ats" ] && ok "appliedThroughSeq=$ats" || bad "appliedThroughSeq missing"
  # Whitelist: no forbidden key anywhere in the response body
  grep -oE "$FORBIDDEN" /tmp/v267-detail.json >/dev/null \
    && bad "forbidden key leaked: $(grep -oE "$FORBIDDEN" /tmp/v267-detail.json | head -1)" \
    || ok "whitelist: no forbidden keys in detail"
fi

# ── 5. Timeline pagination ────────────────────────────────────
code=$(curl -s -o /tmp/v267-tl.json -w '%{http_code}' "$API/processes/$SID/timeline?limit=3")
T=$(cat /tmp/v267-tl.json)
if [ "$code" = 200 ]; then
  tn=$(jsonget "$T" "timeline" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
  [ "${tn:-99}" -le 3 ] && ok "timeline limit honored ($tn≤3)" || bad "timeline returned $tn > limit"
  nc=$(jsonget "$T" "nextCursor"); [ -n "$nc" ] && ok "nextCursor present" || skipf "no nextCursor (short stream)"
else
  bad "timeline → $code"
fi

# ── 6. Visibility: unpublished 404, withdrawn 404-hidden ──────
code=$(curl -s -o /tmp/v267-nf.json -w '%{http_code}' "$API/processes/shp-never-registered")
ec=$(jsonget "$(cat /tmp/v267-nf.json)" "error.code")
[ "$code" = 404 ] && [ "$ec" = "NOT_FOUND" ] && ok "unpublished → 404 NOT_FOUND" \
  || bad "unpublished → $code/$ec (want 404/NOT_FOUND)"

code=$(curl -s -o /tmp/v267-hd.json -w '%{http_code}' "$API/processes/shp-explorer-withdrawn")
ec=$(jsonget "$(cat /tmp/v267-hd.json)" "error.code")
[ "$code" = 404 ] && [ "$ec" = "PROCESS_HIDDEN" ] && ok "withdrawn → 404 PROCESS_HIDDEN (G68)" \
  || bad "withdrawn → $code/$ec (want 404/PROCESS_HIDDEN)"

# ── 7. Second source: process-demo-task ───────────────────────
code=$(curl -s -o /tmp/v267-demo.json -w '%{http_code}' "$API/processes/$DID")
DT=$(cat /tmp/v267-demo.json)
if [ "$code" = 200 ]; then
  [ "$(jsonget "$DT" "process.reality")" = "DIGITAL" ] && ok "demo-task reality=DIGITAL" \
    || bad "demo reality=$(jsonget "$DT" "process.reality")"
  vs=$(jsonget "$DT" "process.trust.verificationStatus")
  [ -n "$vs" ] && ok "demo verificationStatus=$vs" || bad "demo verificationStatus missing"
  sv=$(jsonget "$DT" "snapshot.snapshotVersion")
  echo "$sv" | grep -qE "^pdemo:" && ok "demo snapshot pdemo:<hash>" || bad "demo snapshot=$sv"
  grep -oE "$FORBIDDEN" /tmp/v267-demo.json >/dev/null \
    && bad "forbidden key in demo detail: $(grep -oE "$FORBIDDEN" /tmp/v267-demo.json | head -1)" \
    || ok "whitelist: no forbidden keys in demo detail"
elif [ "$MODE" = "local" ]; then
  skipf "demo-task unreadable locally (PD_SHOWCASE_TASK_ID is prod-DB) — verify on prod"
else
  bad "demo-task → $code (published in registry; want 200)"
fi

# ── 8. ETag / 304 ─────────────────────────────────────────────
etag=$(curl -sI "$API/worlds" | grep -i '^etag:' | tr -d '\r' | cut -d' ' -f2)
if [ -n "$etag" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "If-None-Match: $etag" "$API/worlds")
  [ "$code" = 304 ] && ok "ETag → 304 on unchanged read" || bad "If-None-Match → $code (want 304)"
else
  skipf "no ETag header on /worlds"
fi

echo ""
echo "RESULT: $pass PASS / $fail FAIL / $skip SKIP"
[ "$fail" = 0 ] || exit 1
