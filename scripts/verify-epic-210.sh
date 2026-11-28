#!/usr/bin/env bash
# verify-epic-210.sh — owner-verify для Sluzen XRPL pilot rail (SLICE-210-10).
#
# Использование:
#   VERIFY_TARGET=http://localhost:4199 ./scripts/verify-epic-210.sh
#   VERIFY_TARGET=http://localhost:4199 VERIFY_OPS_TOKEN=<token> ./scripts/verify-epic-210.sh
#   ./scripts/verify-epic-210.sh --with-payment        # тратит testnet XRP, нужен SLUZEN_XRPL_SEED
#
# Только HTTP — не деплоит и не рестартит. Секреты берутся из env, не из скрипта.
# Выход: построчно PASS/FAIL/SKIP + что проверяла строка. Exit 0 если нет FAIL.

set -u
TARGET="${VERIFY_TARGET:-http://localhost:4199}"
OPS_TOKEN="${VERIFY_OPS_TOKEN:-}"
WITH_PAYMENT=0
[ "${1:-}" = "--with-payment" ] && WITH_PAYMENT=1

FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS+1)); }
skip() { echo "SKIP  $1 — $2"; }

b64json() { # decode base64 header → compact JSON
  echo "$1" | base64 -d 2>/dev/null | tr -d '\n'
}
jqget() { # jqget '<json>' '<expr>' via bun (jq не требуем)
  echo "$1" | bun -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); const e='"$2"'; console.log(typeof e==="object"?JSON.stringify(e):e)' 2>/dev/null
}

echo "== EPIC-210 verify — target: $TARGET (paid: $([ $WITH_PAYMENT -eq 1 ] && echo yes || echo no)) =="

# --- 1. unpaid → 402 + PAYMENT-REQUIRED ---------------------------------
R1=$(curl -sS -D /tmp/v210-h1 -o /tmp/v210-b1 -w "%{http_code}" "$TARGET/api/sluzen-pilot" 2>/dev/null)
if [ "$R1" = "402" ]; then
  pass "GET /api/sluzen-pilot без подписи → 402"
  PR=$(grep -i '^PAYMENT-REQUIRED:' /tmp/v210-h1 | tr -d '\r' | cut -d' ' -f2-)
  if [ -n "$PR" ]; then
    J=$(b64json "$PR")
    VER=$(jqget "$J" 'd.x402Version')
    NET=$(jqget "$J" 'd.accepts?.[0]?.network')
    AST=$(jqget "$J" 'd.accepts?.[0]?.asset')
    PTO=$(jqget "$J" 'd.accepts?.[0]?.payTo')
    NONCE1=$(jqget "$J" 'd.accepts?.[0]?.extra?.nonce ?? ""')
    [ "$VER" = "2" ] && pass "PAYMENT-REQUIRED x402Version=2" || fail "x402Version — got '$VER'"
    [ "$NET" = "xrpl:1" ] && pass "network=xrpl:1 (testnet)" || fail "network — got '$NET'"
    [ "$AST" = "XRP" ] && pass "asset=XRP" || fail "asset — got '$AST'"
    echo "$PTO" | grep -qE '^r[1-9A-HJ-NP-Za-km-z]{20,40}$' \
      && pass "payTo валидный classic r-адрес ($PTO)" || fail "payTo — got '$PTO'"
  else
    fail "PAYMENT-REQUIRED header отсутствует"
  fi
else
  fail "GET без подписи → $R1 (ожидался 402)"
fi

# --- 2. nonce per-request (нет challenge-кеша) ---------------------------
R2=$(curl -sS -D /tmp/v210-h2 -o /dev/null -w "%{http_code}" "$TARGET/api/sluzen-pilot" 2>/dev/null)
PR2=$(grep -i '^PAYMENT-REQUIRED:' /tmp/v210-h2 | tr -d '\r' | cut -d' ' -f2-)
if [ "$R2" = "402" ] && [ -n "$PR" ] && [ "$PR" != "$PR2" ]; then
  pass "повторный unsigned GET → новый challenge (nonce различается)"
else
  fail "challenge не меняется между запросами (подозрение на кеш)"
fi

# --- 3. junk signature → typed отказ, не stack trace ---------------------
R3=$(curl -sS -o /tmp/v210-b3 -w "%{http_code}" -H "PAYMENT-SIGNATURE: garbage-not-base64" "$TARGET/api/sluzen-pilot" 2>/dev/null)
B3=$(cat /tmp/v210-b3)
case "$R3" in
  402|503)
    echo "$B3" | grep -qE '"error": ?"(payment_invalid|sluzen_unavailable|settlement_unknown)"' \
      && pass "junk PAYMENT-SIGNATURE → $R3 typed error" || fail "junk sig → $R3 но body не typed: $B3"
    ;;
  *) fail "junk PAYMENT-SIGNATURE → $R3 (ожидался 402/503)";;
esac
echo "$B3" | grep -qiE "at .*\.ts:|Error:|node_modules" \
  && fail "stack trace утёк в body" || pass "нет stack-утечки в body"

# --- 4. oversized signature → typed reject до upstream --------------------
# 402 = gate cap (16KB); 431 = HTTP-слой отсёк хедер раньше — оба валидны.
R4=$(curl -sS -o /dev/null -w "%{http_code}" -H "PAYMENT-SIGNATURE: $(head -c 20000 /dev/zero | tr '\0' 'x')" "$TARGET/api/sluzen-pilot" 2>/dev/null)
case "$R4" in
  402|431) pass "oversized signature → $R4 (pre-upstream reject)";;
  *) fail "oversized sig → $R4";;
esac

# --- 5. method guard: HEAD/POST не settle'ят ------------------------------
R5=$(curl -sS -o /dev/null -w "%{http_code}" -I "$TARGET/api/sluzen-pilot" 2>/dev/null)
[ "$R5" = "405" ] && pass "HEAD → 405 (method-guard)" || fail "HEAD → $R5 (ожидался 405)"

# --- 6. payments-health: sluzen секция -----------------------------------
if [ -n "$OPS_TOKEN" ]; then
  R6=$(curl -sS -o /tmp/v210-b6 -w "%{http_code}" -H "Authorization: Bearer $OPS_TOKEN" "$TARGET/api/payments/health" 2>/dev/null)
  if [ "$R6" = "200" ]; then
    SL=$(jqget "$(cat /tmp/v210-b6)" 'd.sluzen?.status ?? d.rails?.sluzen ?? ""')
    [ -n "$SL" ] && pass "payments-health: sluzen.status=$SL (присутствует, не драгнит ok)" \
                 || fail "payments-health 200 но sluzen-секции нет"
  else
    fail "payments-health → $R6 (ожидался 200 с ops-токеном)"
  fi
else
  skip "payments-health sluzen-секция" "VERIFY_OPS_TOKEN не задан"
fi

# --- 7. paid-ветка (--with-payment) ---------------------------------------
if [ $WITH_PAYMENT -eq 1 ]; then
  if [ -n "${SLUZEN_XRPL_SEED:-}" ]; then
    echo "--- paid e2e (тратит testnet XRP из faucet-кошелька) ---"
    if bun run scripts/sluzen-xrpl-e2e.mts; then
      pass "live e2e: settle → tesSUCCESS + replay-dedupe"
    else
      fail "sluzen-xrpl-e2e.mts exited non-zero (trial key истёк? re-claim invite)"
    fi
  else
    skip "paid e2e" "SLUZEN_XRPL_SEED не задан"
  fi
else
  skip "paid e2e" "запусти с --with-payment (нужен SLUZEN_XRPL_SEED; тратит testnet XRP)"
fi

echo "== Итог: $([ $FAILS -eq 0 ] && echo "OK (no FAIL)" || echo "$FAILS FAIL") =="
exit $([ $FAILS -eq 0 ] && echo 0 || echo 1)
