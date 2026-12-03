#!/usr/bin/env bash
# SLICE-239-9: owner verification — EPIC-239 asset lineage.
#
#   scripts/verify-epic-239.sh prod                  read-only prod checks (default)
#   scripts/verify-epic-239.sh local                 local regression + dogfood
#   scripts/verify-epic-239.sh all                   both
#   scripts/verify-epic-239.sh local --with-mutations   + live testnet anchor run (keys required)
#
# PASS/FAIL/SKIP per line; exit 1 when any FAIL. No deploys, no migrations,
# no restarts — HTTP + tests only. Prod mode is strictly read-only:
# writes are library-phase (D-239-Q6); the DEVIN-TEST rows are seeded already.

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

MODE="${1:-prod}"
MUTATIONS=0
for a in "$@"; do [ "$a" = "--with-mutations" ] && MUTATIONS=1; done

BASE="${VERIFY_BASE_URL:-https://agentbadge.xyz}"
SEED_PARENT="devin-test-239-prodseed-1"
SEED_A="devin-test-239-prodseed-1-split-a"
SEED_B="devin-test-239-prodseed-1-split-b"

pass=0; fail=0; skip=0
ok()   { pass=$((pass+1)); echo "PASS $1"; }
bad()  { fail=$((fail+1)); echo "FAIL $1"; }
skipit(){ skip=$((skip+1)); echo "SKIP $1"; }

json() { python3 -c "$1" 2>/dev/null; }

prod_checks() {
  echo "── prod read-only checks against $BASE"

  # 1. health
  body="$(curl -sL --max-time 20 "$BASE/health")"
  if echo "$body" | grep -q '"status":"healthy"' && echo "$body" | grep -q '"db":"up"'; then
    ok "health — status=healthy db=up"
  else
    bad "health — unexpected body: $(echo "$body" | head -c 120)"
  fi

  # 2. openapi exposes the replay endpoint
  spec="$(curl -sL --max-time 20 "$BASE/openapi.json")"
  if echo "$spec" | grep -q '/api/ledger/shipments/{id}'; then
    ok "openapi — /api/ledger/shipments/{id} documented"
  else
    bad "openapi — shipments replay path missing in spec"
  fi

  # 3. typed negative: unknown shipment → 404 typed error, no internals
  neg="$(curl -sL --max-time 20 -w '\n%{http_code}' "$BASE/api/ledger/shipments/definitely-not-a-real-shipment")"
  code="$(echo "$neg" | tail -1)"
  nbody="$(echo "$neg" | head -n -1)"
  if [ "$code" = "404" ] && echo "$nbody" | grep -q '"not_found"' && ! echo "$nbody" | grep -qiE 'stack|traceback|at Object'; then
    ok "negative — unknown shipment → typed 404 not_found, no stack leak"
  else
    bad "negative — expected typed 404, got code=$code body=$(echo "$nbody" | head -c 120)"
  fi

  # 4. seeded parent replay — lineage block parent → 2 children SPLIT_FROM
  rep="$(curl -sL --max-time 20 "$BASE/api/ledger/shipments/$SEED_PARENT")"
  check="$(echo "$rep" | json '
import sys, json
d = json.load(sys.stdin)
lin = d.get("lineage")
if not lin: print("no-lineage"); raise SystemExit
root = lin["root"]
val = root["assetRef"]["externalReferences"][0]["value"]
ch = root["children"]
qty = sorted([c.get("quantity") for c in ch])
rel = set(c.get("relationType") for c in ch)
if val == "devin-test-239-prodseed-1" and len(ch) == 2 and qty == ["150","250"] and rel == {"SPLIT_FROM"}:
    print("ok")
else:
    print(f"bad root={val} children={len(ch)} qty={qty} rel={rel}")
')"
  if [ "$check" = "ok" ]; then
    ok "lineage — parent → 2 children SPLIT_FROM 150/250kg"
  else
    bad "lineage — $check"
  fi

  # 5. leak sweep: no internal ids / tenant / operationEventRef in lineage
  lin_only="$(echo "$rep" | json '
import sys, json
print(json.dumps(json.load(sys.stdin).get("lineage", {})))
')"
  if echo "$lin_only" | grep -qE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tenant|operationEventRef'; then
    bad "leak-sweep — lineage leaks internal uuid/tenant/opref"
  else
    ok "leak-sweep — lineage carries public refs only"
  fi

  # 6. children replay readable
  for child in "$SEED_A" "$SEED_B"; do
    ccode="$(curl -sL -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/api/ledger/shipments/$child")"
    if [ "$ccode" = "200" ]; then
      ok "child replay — $child → 200"
    else
      bad "child replay — $child → $ccode"
    fi
  done

  # 7. independent anchor verification (testnet evidence, read-only RPC)
  if command -v bun >/dev/null 2>&1; then
    ev_root="../../docs/EPICS/239-asset-lineage/evidence"
    if [ -f "$ev_root/commitment-artifact-split-a.json" ]; then
      out="$(ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io timeout 60 bun scripts/verify-commitment-anchor.ts \
        "$ev_root/commitment-artifact-split-a.json" \
        0x028dfabea7b01d61523dd04e18b361388261e1aa4f1d6f28bf5b56705a13e0bf 2>/dev/null | grep -o '"memoId": true\|"memoData": true\|"sealedField": true' | sort -u | wc -l)"
      if [ "$out" = "3" ]; then
        ok "anchor-verify — split-a memoId/memoData/sealedField all true (testnet)"
      else
        bad "anchor-verify — independent check failed or partial ($out/3 checks)"
      fi
    else
      skipit "anchor-verify — evidence artifacts not found at $ev_root"
    fi
  else
    skipit "anchor-verify — bun not installed"
  fi

  if [ "$MUTATIONS" = "1" ]; then
    echo "── prod mutations: none by design — writes are library-phase (D-239-Q6), read-only surface only"
  fi
}

local_checks() {
  echo "── local regression + dogfood (cwd: $(pwd))"

  if ! command -v bun >/dev/null 2>&1; then
    skipit "local — bun not installed"
    return
  fi

  # 1. asset lineage regression suites
  if bunx vitest run tests/process/asset-operations.test.ts tests/process/asset-lineage-queries.test.ts tests/process/asset-lineage-constraints.test.ts tests/supply-chain/replay-lineage.test.ts >/tmp/v239-suites.log 2>&1; then
    ok "regression — asset operations/constraints/queries/replay-lineage suites green"
  else
    bad "regression — vitest failures, see /tmp/v239-suites.log: $(tail -5 /tmp/v239-suites.log | head -c 200)"
  fi

  # 2. e2e dogfood script suite (spawns the real script in --local)
  if bunx vitest run tests/process/asset-lineage-e2e-dogfood.test.ts >/tmp/v239-e2e.log 2>&1; then
    ok "e2e-dogfood — subprocess suite green (split→lineage→commitment→mock anchor)"
  else
    bad "e2e-dogfood — see /tmp/v239-e2e.log: $(tail -5 /tmp/v239-e2e.log | head -c 200)"
  fi

  # 3. direct local dogfood run — exit 0 + conservation visible in report
  run_out="$(bun scripts/asset-lineage-e2e-dogfood.ts --local 2>/dev/null | tail -1)"
  cons="$(echo "$run_out" | json '
import sys, json
d = json.load(sys.stdin)
ch = d["split"]["children"]
total = sum(float(c["quantity"]) for c in ch)
print("ok" if total == 400.0 and d["lineage"]["rebuildBitStable"] else "bad")
')"
  if [ "$cons" = "ok" ]; then
    ok "local-dogfood — split 400→250+150 conserved, lineage rebuild bit-stable"
  else
    bad "local-dogfood — conservation/rebuild check failed"
  fi

  # 4. mutations opt-in: live testnet anchor run
  if [ "$MUTATIONS" = "1" ]; then
    if [ -f .env ] && grep -q '^ARC_OPS_KEY=' .env && grep -q '^ARC_VERDICT_SIGNER_KEY=' .env; then
      if bun scripts/asset-lineage-e2e-dogfood.ts --live --yes >/tmp/v239-live.log 2>&1; then
        tx="$(grep -o '"txHash":"0x[0-9a-f]*"' /tmp/v239-live.log | head -1 | cut -d'"' -f4)"
        ok "live-mutations — testnet anchors green (first tx ${tx:-unknown})"
      else
        bad "live-mutations — live run failed, see /tmp/v239-live.log"
      fi
    else
      skipit "live-mutations — ARC_OPS_KEY/ARC_VERDICT_SIGNER_KEY missing in .env (honest skip, authed branch)"
    fi
  fi
}

case "$MODE" in
  prod)  prod_checks ;;
  local) local_checks ;;
  all)   local_checks; prod_checks ;;
  *) echo "usage: $0 [prod|local|all] [--with-mutations]"; exit 2 ;;
esac

echo "── summary: $pass PASS / $fail FAIL / $skip SKIP"
[ "$fail" = "0" ] || exit 1
