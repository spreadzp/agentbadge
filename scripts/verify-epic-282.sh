#!/usr/bin/env bash
#
# verify-epic-282.sh — EPIC-282 «x402 receipt-pull» owner verification.
# Prints PASS/FAIL/SKIP per check. HTTP only — no deploy/migrate/restart.
#
# Usage: ./scripts/verify-epic-282.sh [local|prod] [--with-mutations]
#
# Modes: local → http://localhost:4021, prod → https://agentbadge.xyz (default).
# Semantic contract: typed claims (D-282-CN, 2026-12-02) — responses must
# carry schemaVersion/claimType/claims and never synthetic artifacts.
#
# Env (optional):
#   PAYER_KEY  — ephemeral private key for signed legs (never a payout key!);
#                unset → signed legs SKIP honestly.
#   BASE       — override target base URL.
#
set -uo pipefail

MODE="prod"; MUT=0
for a in "$@"; do
  case "$a" in
    local|prod) MODE="$a" ;;
    --with-mutations) MUT=1 ;;
    -h|--help) sed -n '1,18p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ "$MODE" = "local" ]; then BASE="${BASE:-http://localhost:4021}";
else BASE="${BASE:-https://agentbadge.xyz}"; fi

pass=0; fail=0; skip=0
ok()   { echo "PASS  $1"; pass=$((pass+1)); }
bad()  { echo "FAIL  $1"; fail=$((fail+1)); }
skipf(){ echo "SKIP  $1"; skip=$((skip+1)); }

jsonget() { python3 -c "import json,sys
try: d=json.loads(sys.argv[1])
except Exception: print(''); sys.exit(0)
cur=d
for s in sys.argv[2].split('.'):
    if not isinstance(cur,dict): cur=None; break
    cur=cur.get(s)
    if cur is None: break
print('' if cur is None else (json.dumps(cur) if isinstance(cur,(dict,list)) else cur))" "$1" "$2"; }

EP="/.well-known/x402-receipt"
NET="${VERIFY_NET:-eip155:5042}"
NONCE="0x$(python3 -c "import secrets;print(secrets.token_hex(32))")"
echo "== EPIC-282 receipt-pull verify → $BASE (network $NET, fresh nonce)"

# 1. unsigned → uniform 401
B=$(curl -sS -m 15 "$BASE$EP?network=$NET&payer=0x0000000000000000000000000000000000000001&nonce=$NONCE")
[ "$(jsonget "$B" error)" = "unauthorized" ] && ok "unsigned → uniform 401" || bad "unsigned body: $B"

# 2. malformed → uniform 400
B=$(curl -sS -m 15 "$BASE$EP?network=x")
[ "$(jsonget "$B" error)" = "invalid_request" ] && ok "malformed → uniform 400" || bad "malformed body: $B"

# 3. Link discovery on a paid route 402
H=$(curl -sS -m 15 -o /dev/null -D - -X POST "$BASE/api/eaas/verdicts" -H 'content-type: application/json' -d '{}')
echo "$H" | grep -qi "x402-receipt" && ok "Link discovery header on 402" || bad "no Link header on paid-route 402"

# signed legs need a key
if [ -z "${PAYER_KEY:-}" ]; then
  skipf "signed legs (set PAYER_KEY to an ephemeral key)"
else
  PAYER=$(PAYER_KEY="$PAYER_KEY" bun -e 'import{privateKeyToAccount}from"viem/accounts";console.log(privateKeyToAccount(process.env.PAYER_KEY).address.toLowerCase())' 2>/dev/null)
  AUTH=$(bun scripts/receipt-pull-dogfood.mts auth PAYER_KEY "$NET" "$PAYER" "$NONCE" 2>/dev/null | tail -1)
  if [ -z "$AUTH" ]; then skipf "signed legs (auth helper failed)"; else
    RESP=$(curl -sS -m 20 "$BASE$EP?network=$NET&payer=$PAYER&nonce=$NONCE" -H "X402-Receipt-Auth: $AUTH")

    # 4. typed contract metadata
    V=$(jsonget "$RESP" verdict)
    [ "$(jsonget "$RESP" version)" = "x402receipt1" ] && \
    [ "$(jsonget "$RESP" schemaVersion)" = "1" ] && \
    [ "$(jsonget "$RESP" claimType)" = "agentbadge.x402-payment-evidence" ] \
      && ok "typed contract metadata (version/schemaVersion/claimType)" || bad "metadata missing: $RESP"

    # 5. fresh nonce → not_found with typed chain claims
    if [ "$V" = "not_found" ]; then
      echo "$RESP" | grep -q '"chain.authorizationState"' \
        && ok "not_found + typed chain.authorizationState claims" \
        || bad "not_found without chain provenance: $RESP"
    else bad "fresh nonce verdict=$V (want not_found)"; fi

    # 6. no synthetic artifacts
    if [ -z "$(jsonget "$RESP" paymentResponse)" ] && [ -z "$(jsonget "$RESP" settledAt)" ]; then
      ok "no synthetic paymentResponse / unqualified settledAt"
    else bad "synthetic artifact present: $RESP"; fi

    # 7. replay same sig → 401
    B=$(curl -sS -m 15 "$BASE$EP?network=$NET&payer=$PAYER&nonce=$NONCE" -H "X402-Receipt-Auth: $AUTH")
    [ "$(jsonget "$B" error)" = "unauthorized" ] && ok "replay same sig → 401" || bad "replay body: $B"

    # 8. unsupported network → explicit 400, never not_found
    NONCE2="0x$(python3 -c "import secrets;print(secrets.token_hex(32))")"
    AUTH2=$(bun scripts/receipt-pull-dogfood.mts auth PAYER_KEY "eip155:999999" "$PAYER" "$NONCE2" 2>/dev/null | tail -1)
    B=$(curl -sS -m 15 "$BASE$EP?network=eip155:999999&payer=$PAYER&nonce=$NONCE2" -H "X402-Receipt-Auth: $AUTH2")
    [ "$(jsonget "$B" error)" = "unsupported_network" ] && ok "unsupported network → 400 (never not_found)" || bad "unsupported network body: $B"

    # 9. delivered consistency guard (only meaningful when verdict=delivered)
    if [ "$V" = "delivered" ]; then
      echo "$RESP" | grep -q '"fulfillment"' && echo "$RESP" | grep -q '"VALID"' \
        && ok "delivered carries VALID fulfillment claim" \
        || bad "delivered without fulfillment evidence: $RESP"
    else skipf "delivered-consistency (no delivered payment on this nonce — expected)"; fi
  fi
fi

if [ "$MUT" = "1" ]; then
  skipf "mutation legs — use scripts/receipt-pull-dogfood.mts pay-testnet manually (budgeted)"
fi

echo "== done: PASS=$pass FAIL=$fail SKIP=$skip"
[ "$fail" = "0" ]
