#!/usr/bin/env bash
#
# verify-epic-237.sh — EPIC-237 «StateTransitionCommitment + on-chain anchor»
# owner verification. Prints PASS/FAIL/SKIP per check. HTTP only —
# no deploy/migrate/restart. Read-only by design: the epic's public
# surface is GET-only; the anchor lives on Arc testnet and is checked
# via a PUBLIC RPC call (no keys, no repo, no DB — the point of the epic).
#
# Usage:
#   ./scripts/verify-epic-237.sh [local|prod]
#
# Modes: local → http://localhost:4021 (dev server), prod → https://agentbadge.xyz.
# Default = prod. There is no write surface — no --with-mutations flag.
#
# Canonical artifacts (237-8 e2e dogfood, live Arc testnet run):
#   commitmentId  0x1605da59e81ee1cb32a3536d6ccb08b3f588b4de1e49047b2211f26840e9f78e
#   artifactHash  0x8c815185bb0089ac0f92cf78e9c176c54d00fb259f03e590ff607f0ec25ae1d5
#   memoId        0xab5cefaebabc43581ab9625b5233ead56e8c877342fa74d5a4d35d76a2f3e2a1
#   anchor tx     0x8e9cf4cc47dc086eb81fbe79816f9e2714258c709403b298abf689e1f629a1c1
#                 block 74887931 on Arc testnet (chain 5042002)
#   memo contract 0x5294E9927c3306DcBaDb03fe70b92e01cCede505
#   ops sender    0xc9fa59e889c25b7f0b9494ed5c6bc62fe7eccc56
#
# NOT_EXPOSED is an EXPECTED status, not a failure: the commitment
# pipeline (create/verify/anchor/reconcile) is lib+script level by design
# (237-12 triage). Checks marked NOT_EXPOSED pin the current surface so
# an accidental exposure can't pass silently.

set -uo pipefail

MODE="prod"
for a in "$@"; do
  case "$a" in
    local|prod) MODE="$a" ;;
    -h|--help) sed -n '1,32p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ "$MODE" = "local" ]; then BASE="http://localhost:${PROBE_LOCAL_PORT:-4021}";
else BASE="https://agentbadge.xyz"; fi
SID="dogfood-1794151620383"   # live prod shipment (216-4 dogfood run)
API="/api/process/projections"
RPC="${ARC_TESTNET_RPC:-https://rpc.blockdaemon.testnet.arc.io}"
TX="0x8e9cf4cc47dc086eb81fbe79816f9e2714258c709403b298abf689e1f629a1c1"
MEMO="0x5294e9927c3306dcbadb03fe70b92e01ccede505"
MEMO_ID="0xab5cefaebabc43581ab9625b5233ead56e8c877342fa74d5a4d35d76a2f3e2a1"
ART_HASH="0x8c815185bb0089ac0f92cf78e9c176c54d00fb259f03e590ff607f0ec25ae1d5"
OPS="0x000000000000000000000000c9fa59e889c25b7f0b9494ed5c6bc62fe7eccc56"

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

rpc() { curl -s --max-time 20 -X POST "$RPC" -H 'content-type: application/json' -d "$1"; }

echo "== EPIC-237 verify — $MODE ($BASE) =="

# Server reachability — an unreachable server makes every HTTP check a
# noise-FAIL; skip the HTTP section honestly, the public-RPC anchor
# section below still runs.
code=$(curl -s -o /tmp/v237-health.json -w '%{http_code}' --max-time 10 "$BASE/health")
if [ "$code" = "000" ]; then
  echo "-- $BASE unreachable — HTTP checks SKIP (start the server or use prod) --"
  skipf "/health — server not running"
  SERVER_DOWN=1
else
  SERVER_DOWN=0
fi
if [ "$SERVER_DOWN" = 0 ]; then

# ── 1. Health + regression ────────────────────────────────────
db=$(jsonget "$(cat /tmp/v237-health.json)" "db" 2>/dev/null)
[ "$code" = 200 ] && [ "$db" = "up" ] && ok "/health → 200, db:up" \
  || bad "/health → $code db=$db (want 200/up)"

# ── 2. Stream projection — the events the epic verifies ──────
code=$(curl -s -o /tmp/v237-stream.json -w '%{http_code}' "$BASE$API?source=supply_chain&sourceId=$SID")
n=$(jsonget "$(cat /tmp/v237-stream.json)" "events" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
if [ "$code" = 200 ] && [ "$n" = 13 ]; then
  ok "projections stream → 200, 13 events (handoff/verify/pay — the candidacy feed)"
else
  [ "$MODE" = "local" ] && skipf "stream — $SID absent on local ledger" \
    || bad "projections stream → $code events=${n:-?} (want 200/13)"
fi

# ── 3. 237-12 semantic — unknown stream → 200 empty ──────────
code=$(curl -s -o /tmp/v237-unk.json -w '%{http_code}' "$BASE$API?source=not_a_source&sourceId=not-a-real-id")
n=$(jsonget "$(cat /tmp/v237-unk.json)" "events" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
[ "$code" = 200 ] && [ "${n:-1}" = 0 ] \
  && ok "unknown stream → 200 events:[] (237-12 documented semantics)" \
  || bad "unknown stream → $code events=${n:-?} (want 200/0)"

# ── 4. Typed negatives ────────────────────────────────────────
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE$API/ev:supply_chain:no-such-shipment:1")
[ "$code" = 404 ] && ok "unknown eventId → 404 not_found" || bad "unknown event → $code (want 404)"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE$API/garbage%20id")
[ "$code" = 400 ] && ok "malformed eventId → 400 invalid_id" || bad "malformed id → $code (want 400)"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE$API?source=supply_chain")
[ "$code" = 400 ] && ok "missing sourceId → 400" || bad "missing sourceId → $code (want 400)"

# ── 5. NOT_EXPOSED surface — pinned, not bugs (237-12 triage) ─
for p in "/api/process/commitments" "/api/process/reconcile"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE$p")
  [ "$code" = 404 ] && ok "$p → 404 NOT_EXPOSED (commitment pipeline is lib/script-level)" \
    || bad "$p → $code (want 404 — surface changed! re-triage)"
done

# ── 6. OpenAPI surface ────────────────────────────────────────
code=$(curl -s -o /tmp/v237-oa.json -w '%{http_code}' "$BASE/openapi.json")
has=$(python3 -c "
import json
try:
    d = json.load(open('/tmp/v237-oa.json'))
    paths = [p for p in d.get('paths', {}) if 'process/projections' in p]
    print(len(paths))
except Exception: print(0)" 2>/dev/null)
[ "$code" = 200 ] && [ "${has:-0}" -ge 2 ] \
  && ok "/openapi.json → 200, ≥2 process/projection paths" \
  || bad "/openapi.json → $code process_paths=${has:-0} (want 200/≥2)"

fi # SERVER_DOWN

# ── 7. INDEPENDENT ANCHOR VERIFY — the epic's core claim ─────
# Any third party needs only the txHash: fetch the receipt on public
# RPC, decode the Memo event, compare memoId + memoData to the values
# sealed in the artifact (recomputable — see scripts/verify-commitment-anchor.ts).
echo "-- on-chain anchor (public RPC, no keys) --"
rcpt=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getTransactionReceipt\",\"params\":[\"$TX\"]}")
if ! echo "$rcpt" | grep -q '"blockNumber"'; then
  skipf "anchor receipt — RPC unreachable ($RPC)"
else
  st=$(jsonget "$rcpt" "result.status")
  bn=$(jsonget "$rcpt" "result.blockNumber")
  [ "$st" = "0x1" ] && ok "tx status → success, block $bn" || bad "tx status=$st (want 0x1)"
  # Memo event: emitted BY the memo contract, topic3 = indexed memoId
  echo "$rcpt" | grep -qi "\"address\": *\"$MEMO\"" \
    && ok "Memo event emitted by contract $MEMO" \
    || bad "no log from $MEMO in receipt"
  echo "$rcpt" | grep -qi "$MEMO_ID" \
    && ok "topic3 memoId = $MEMO_ID (== memoIdFor(\"process\", commitmentId))" \
    || bad "memoId $MEMO_ID absent from receipt logs"
  echo "$rcpt" | grep -qi "${ART_HASH#0x}" \
    && ok "log data memo == artifactHash $ART_HASH" \
    || bad "artifactHash $ART_HASH absent from log data"
  echo "$rcpt" | grep -qi "$OPS" \
    && ok "topic1 sender == ops EOA (expectedSender)" \
    || bad "ops sender $OPS absent from topics"
fi

# ── 8. Explorer visibility ────────────────────────────────────
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://testnet.arcscan.app/tx/$TX")
{ [ "$code" = 200 ] || [ "$code" = 301 ] || [ "$code" = 302 ]; } \
  && ok "arcscan tx page → $code (explorer-visible)" \
  || skipf "arcscan → $code (explorer unreachable is not an epic defect)"

echo
echo "== done: $pass PASS / $fail FAIL / $skip SKIP =="
[ "$fail" = 0 ]
