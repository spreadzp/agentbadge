#!/usr/bin/env bash
#
# verify-epic-260.sh — EPIC-260 «Process Demo App» owner verification.
# Prints PASS/FAIL/SKIP per check. HTTP only — no deploy/migrate/restart.
#
# Usage:
#   ./scripts/verify-epic-260.sh [local|prod] [--with-mutations]
#
# Modes: local → http://localhost:4021 (dev server), prod → https://agentbadge.xyz.
# Default = prod. --with-mutations adds the burst-429 leg (rate-limiter
# evidence; abusive traffic, hence opt-in).
#
# Env (all optional):
#   PROD_ADMIN_API_KEY — break-glass X-Admin-Key → operator-surface checks
#                        (tasks list, demo reconcile); else SKIP.
#   SHOWCASE_HOST      — public vitrine host (default demo.agentbadge.xyz);
#                        unresolvable → that check is SKIP, not FAIL.
#   VERIFY_TASK_ID     — expected canonical task id; default = whatever the
#                        live showcase pins (self-describing contract).
#
set -uo pipefail

MODE="prod"; MUT=0
for a in "$@"; do
  case "$a" in
    local|prod) MODE="$a" ;;
    --with-mutations) MUT=1 ;;
    -h|--help) sed -n '1,20p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ "$MODE" = "local" ]; then BASE="http://localhost:${PROBE_LOCAL_PORT:-4021}";
else BASE="https://agentbadge.xyz"; fi
API="$BASE/api/demo"; VITRINE="https://${SHOWCASE_HOST:-demo.agentbadge.xyz}"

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

echo "== EPIC-260 verify — $MODE ($BASE) =="

# ── 1. Public demo API — contract ─────────────────────────────
# 60/min per-IP bucket — a previous run's burst may still hold the
# window; one drain-and-retry keeps back-to-back runs honest.
code=$(curl -s -o /tmp/v260-tasks.json -w '%{http_code}' -L "$API/tasks")
if [ "$code" = 429 ]; then
  echo ".. rate-limit window held — draining 65s"
  sleep 65
  code=$(curl -s -o /tmp/v260-tasks.json -w '%{http_code}' -L "$API/tasks")
fi
[ "$code" = 200 ] && ok "GET /api/demo/tasks → 200" || bad "tasks → $code (want 200)"
tn=$(jsonget "$(cat /tmp/v260-tasks.json)" "tasks" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
[ "${tn:-0}" -ge 1 ] && ok "tasks non-empty ($tn)" || bad "tasks empty"

code=$(curl -s -o /tmp/v260-showcase.json -w '%{http_code}' -L "$API/showcase")
[ "$code" = 200 ] && ok "GET /api/demo/showcase → 200" || bad "showcase → $code (want 200)"
S=$(cat /tmp/v260-showcase.json)

# ── 2. Canonical showcase ─────────────────────────────────────
canon=$(jsonget "$S" "showcase.canonical")
[ "$canon" = "True" ] && ok "showcase.canonical = true (pinned task)" \
  || bad "canonical=$canon — PD_SHOWCASE_TASK_ID not set?"
tid=$(jsonget "$S" "showcase.taskId")
exp="${VERIFY_TASK_ID:-$tid}"
[ "$tid" = "$exp" ] && [ -n "$tid" ] && ok "canonical taskId = ${tid:0:8}…" \
  || bad "taskId=$tid (want $exp)"

# ── 3. Verification (3-factor verdict + signature) ────────────
dec=$(jsonget "$S" "showcase.view.verification.decision")
[ "$dec" = "ACCEPTED" ] && ok "verdict ACCEPTED" || bad "decision=$dec"
rc=$(jsonget "$S" "showcase.view.verification.reasonCodes[0]")
[ "$rc" = "THREE_FACTOR_APPROVED" ] && ok "reasonCode THREE_FACTOR_APPROVED" || bad "reasonCodes=$rc"
rv=$(jsonget "$S" "showcase.view.verification.factors.reviewerVerdict")
ci=$(jsonget "$S" "showcase.view.verification.factors.ciVerdict")
vo=$(jsonget "$S" "showcase.view.verification.factors.verifierOutcome")
[ "$rv" = "APPROVED" ] && [ "$ci" = "PASSED" ] && [ "$vo" = "APPROVE" ] \
  && ok "factors: review APPROVED + CI PASSED + verifier APPROVE" \
  || bad "factors: review=$rv ci=$ci verifier=$vo"
sig=$(jsonget "$S" "showcase.view.verification.signature")
signer=$(jsonget "$S" "showcase.view.verification.signature" >/dev/null; jsonget "$S" "showcase.view.verification.signer")
case "$sig" in 0x*) ok "verdict EIP-712 signature present (${sig:0:12}…)";; *) bad "no signature";; esac
case "$signer" in 0x*) ok "signer address present (${signer:0:10}…)";; *) bad "no signer";; esac
sha=$(jsonget "$S" "showcase.view.verification.snapshot.headSha")
case "$sha" in ????????????????????????????????????????) ok "pinned headSha $sha";;
  *) bad "headSha=$sha";;
esac

# ── 4. Settlement — chain-truth consistency ───────────────────
st=$(jsonget "$S" "showcase.view.status")
[ "$st" = "SETTLED" ] && ok "task status SETTLED" || bad "status=$st (want SETTLED)"
sst=$(jsonget "$S" "showcase.view.settlement.state")
[ "$sst" = "settled" ] && ok "settlement.state settled" || bad "settlement.state=$sst"
obs=$(jsonget "$S" "showcase.view.settlement.obligations")
n_conf=$(echo "$obs" | python3 -c "import json,sys;print(sum(1 for o in json.load(sys.stdin) if o['status']=='CONFIRMED' and o.get('escrowState')=='released' and (o.get('releaseTxHash') or '').startswith('0x')))" 2>/dev/null)
n_obs=$(echo "$obs" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
[ "${n_conf:-0}" = "${n_obs:-0}" ] && [ "${n_obs:-0}" -ge 1 ] \
  && ok "all $n_obs obligations CONFIRMED (escrow released + releaseTxHash)" \
  || bad "obligations confirmed $n_conf/$n_obs"
settled=$(jsonget "$S" "showcase.view.economics.settled")
paid=$(jsonget "$S" "showcase.view.economics.actualPaid")
delta=$(jsonget "$S" "showcase.view.economics.delta")
[ "$settled" = "$paid" ] && [ "${delta:-x}" = "0" ] \
  && ok "economics reconcile: settled=$settled actualPaid=$paid delta=0" \
  || bad "economics: settled=$settled paid=$paid delta=$delta"

# ── 5. Task detail + project + agents ─────────────────────────
code=$(curl -s -o /tmp/v260-task.json -w '%{http_code}' -L "$API/tasks/$tid")
[ "$code" = 200 ] && ok "GET /api/demo/tasks/:id → 200" || bad "task detail → $code"
tl=$(jsonget "$(cat /tmp/v260-task.json)" "task.timeline" | python3 -c "import json,sys;print(len(json.load(sys.stdin)))" 2>/dev/null)
[ "${tl:-0}" -ge 1 ] && ok "task timeline non-empty ($tl events)" || bad "timeline empty"
code=$(curl -s -o /tmp/v260-agents.json -w '%{http_code}' -L "$API/agents")
agents=$(jsonget "$(cat /tmp/v260-agents.json)" "agents" | python3 -c "import json,sys;print(sum(1 for a in json.load(sys.stdin) if a.get('agentId','').startswith('eip155:') and a.get('wallet','').startswith('0x')))" 2>/dev/null)
[ "$code" = 200 ] && [ "${agents:-0}" -ge 1 ] && ok "agents view → $agents provenance cards (ERC-8004 + wallet)" \
  || bad "agents → code=$code cards=$agents"
code=$(curl -s -o /tmp/v260-proj.json -w '%{http_code}' -L "$API/project")
ptot=$(jsonget "$(cat /tmp/v260-proj.json)" "project.settledTotal")
ppaid=$(jsonget "$(cat /tmp/v260-proj.json)" "project.actualPaidTotal")
[ "$code" = 200 ] && [ "$ptot" = "$ppaid" ] && [ -n "$ptot" ] \
  && ok "project aggregate → settledTotal=$ptot = actualPaidTotal" \
  || bad "project → code=$code settled=$ptot paid=$ppaid"

# ── 6. ETag / 304 ─────────────────────────────────────────────
etag=$(curl -s -D- -o /dev/null -L "$API/tasks" | grep -i '^etag:' | tr -d '\r' | cut -d' ' -f2)
if [ -n "$etag" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -L "$API/tasks" -H "If-None-Match: $etag")
  [ "$code" = 304 ] && ok "ETag → 304 revalidation" || bad "If-None-Match → $code (want 304)"
else
  bad "no ETag header on /api/demo/tasks"
fi

# ── 7. Webhook signature gate (negative contract) ─────────────
code=$(curl -s -o /tmp/v260-wh.json -w '%{http_code}' -X POST "$BASE/webhooks/github" \
  -H 'content-type: application/json' -d '{}')
wc=$(jsonget "$(cat /tmp/v260-wh.json)" "code")
[ "$code" = 401 ] && [ "$wc" = "BAD_SIGNATURE" ] && ok "webhook unsigned POST → 401 BAD_SIGNATURE" \
  || bad "webhook unsigned → $code/$wc (want 401 BAD_SIGNATURE)"

# ── 8. Public vitrine ─────────────────────────────────────────
vhost="$(echo "$VITRINE" | sed 's|https://||')"
code=$(curl -s -m 20 -o /tmp/v260-vitrine.html -w '%{http_code}' -L "$VITRINE" 2>/dev/null)
if [ "$code" = 200 ] && grep -q "$tid" /tmp/v260-vitrine.html; then
  ok "vitrine $VITRINE → 200 + canonical task id in page"
elif [ "$code" = 200 ]; then
  bad "vitrine 200 but task id absent (fixture mode? NEXT_PUBLIC_DEMO_API unset)"
elif [ "$code" = 000 ]; then
  if dig +short "$vhost" A @1.1.1.1 2>/dev/null | grep -q .; then
    skipf "vitrine $VITRINE — public DNS live, local resolver still stale"
  else
    bad "vitrine $VITRINE — does not resolve publicly either"
  fi
else
  bad "vitrine → $code"
fi

# ── 9. Operator surface (optional) ────────────────────────────
if [ -n "${PROD_ADMIN_API_KEY:-}" ]; then
  code=$(curl -s -o /tmp/v260-adm.json -w '%{http_code}' -m 30 \
    -H "x-admin-key: $PROD_ADMIN_API_KEY" "$BASE/admin/process-demo/tasks")
  [ "$code" = 200 ] && grep -q "$tid" /tmp/v260-adm.json \
    && ok "operator tasks list contains canonical task" \
    || bad "operator tasks → $code"
  code=$(curl -s -o /tmp/v260-rec.json -w '%{http_code}' -m 30 \
    -H "x-admin-key: $PROD_ADMIN_API_KEY" "$BASE/admin/process-demo/demo/reconcile")
  [ "$code" = 200 ] && ok "demo reconcile report → 200 (machine check live)" \
    || bad "demo reconcile → $code"
else
  skipf "operator surface — PROD_ADMIN_API_KEY not set"
fi

# ── 10. Rate-limit evidence (mutations leg) ───────────────────
if [ "$MUT" = 0 ]; then
  skipf "burst-429 — rerun with --with-mutations"
else
  hit=$(seq 1 80 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' "$API/tasks" \
    | grep -c '^429$')
  [ "${hit:-0}" -ge 1 ] && ok "burst → $hit×429 (demo rate limiter live; per-machine bucket)" \
    || bad "no 429 after 80-req parallel burst (limiter silent?)"
fi

echo
echo "== done: $pass PASS / $fail FAIL / $skip SKIP =="
[ "$fail" = 0 ]
