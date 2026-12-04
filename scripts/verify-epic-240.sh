#!/usr/bin/env bash
# verify-epic-240.sh — EPIC-240 physical measurement owner verification.
#
#   scripts/verify-epic-240.sh prod                  read-only prod checks (default)
#   scripts/verify-epic-240.sh local                 local regression + offline evidence checks
#   scripts/verify-epic-240.sh all                   both
#   scripts/verify-epic-240.sh prod --with-mutations + one tiny OWNER-TEST document upload
#
# PASS/FAIL/SKIP per line; exit 1 when any FAIL. HTTP/tests only — no deploys,
# migrations or restarts. Prod default is read-only. The optional mutation leg
# uses a freshly generated ephemeral wallet inside one bun process, uploads one
# small OWNER-TEST text document, and never prints the key or signature.
# Positive measurement ingest is not re-signed here: it requires the registered
# DEVIN-TEST device secret. The independent seq6 proof is checked through its
# public immutable artifact instead.

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

MODE="prod"; MUTATIONS=0
for a in "$@"; do
  case "$a" in
    prod|local|all) MODE="$a" ;;
    --with-mutations) MUTATIONS=1 ;;
    -h|--help) sed -n '1,18p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

BASE="${VERIFY_BASE_URL:-https://agentbadge.xyz}"
[ "$MODE" = "local" ] && BASE="${VERIFY_BASE_URL:-http://localhost:${PROBE_LOCAL_PORT:-4021}}"
PARENT="devin-test-240-prodseed-1"
CHILD_A="devin-test-240-prodseed-1-split-a"
CHILD_B="devin-test-240-prodseed-1-split-b"
SEQ6="0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629"
SEQ5="0xad60b8aa30f9dcb294d057c6fb85932b535de5ef797c9b0bb29ec019853049b1"
CSP_PROBE="0x052eda50eb82a8d154afa8882cb024fc0a20129e441ea0a42fb044deca5270fe"
EV="docs/EPIC-240/evidence"
RUN="OWNER-TEST-$(date +%s | tail -c 8)"

pass=0; fail=0; skip=0
ok()   { pass=$((pass+1)); echo "PASS $1"; }
bad()  { fail=$((fail+1)); echo "FAIL $1"; }
skipit(){ skip=$((skip+1)); echo "SKIP $1"; }

jsonpy() { python3 -c "$1" "${@:2}" 2>/dev/null; }

check_replay() { # check_replay <file> <parent|childA|childB>
  python3 - "$1" "$2" <<'PY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1])); kind=sys.argv[2]
except Exception: print('parse-error'); raise SystemExit
ms=d.get('measurements')
if not isinstance(ms,list): print('no-measurements'); raise SystemExit
seq=sorted(m.get('sequenceNumber') for m in ms)
want={'parent':[1],'childA':[2,3],'childB':[4,5]}[kind]
trust=all(m.get('assessedTrustLevel')=='SIGNED_DEVICE' for m in ms)
status=all(m.get('verificationStatus')=='verified-artifact-and-accepted-ingest' for m in ms)
marker=all(m.get('testDataMarker')=='DEVIN-TEST' for m in ms)
declared=all(m.get('declaredTrustLevel')=='DECLARED' for m in ms)
if seq==want and trust and status and marker and declared: print('ok')
else: print(f'bad seq={seq} trust={trust} status={status} marker={marker} declared={declared}')
PY
}

lineage_check() { # lineage_check <file>
  python3 - "$1" <<'PY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print('parse-error'); raise SystemExit
root=(d.get('lineage') or {}).get('root') or {}
ch=root.get('children') or []
qty=sorted(str(c.get('quantity')) for c in ch)
rel={c.get('relationType') for c in ch}
if len(ch)==2 and qty==['150','250'] and rel=={'SPLIT_FROM'}: print('ok')
else: print(f'bad children={len(ch)} qty={qty} rel={sorted(rel)}')
PY
}

prod_checks() {
  echo "── prod read-only checks against $BASE"

  code=$(curl -sL -o /tmp/v240-health.json -w '%{http_code}' --max-time 20 "$BASE/health")
  hb=$(cat /tmp/v240-health.json 2>/dev/null)
  if [ "$code" = 200 ] && echo "$hb" | grep -q '"status":"healthy"' && echo "$hb" | grep -q '"db":"up"'; then
    gc=$(echo "$hb" | jsonpy 'import json,sys; print(json.loads(sys.argv[1]).get("gitCommit",""))' "$hb")
    ok "health — 200 status=healthy db=up gitCommit=${gc:-unknown}"
  else
    bad "health — code=$code body=$(echo "$hb" | head -c 120)"
  fi

  code=$(curl -sL -o /tmp/v240-openapi.json -w '%{http_code}' --max-time 20 "$BASE/openapi.json")
  if [ "$code" = 200 ] \
    && grep -q '/api/v1/measurements' /tmp/v240-openapi.json \
    && grep -q '/api/v1/documents' /tmp/v240-openapi.json \
    && grep -q '/api/v1/artifacts/{digest}' /tmp/v240-openapi.json \
    && grep -q '/api/ledger/shipments/{id}' /tmp/v240-openapi.json; then
    ok "openapi — measurement/document/artifact/replay paths documented"
  else
    bad "openapi — code=$code or required EPIC-240 path missing"
  fi
  if grep -q 'artifacts/0x2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' /tmp/v240-openapi.json; then
    ok "openapi examples — artifactUri keyed by artifactDigest"
  else
    bad "openapi examples — artifactUri artifactDigest example missing"
  fi

  for item in "$PARENT:parent" "$CHILD_A:childA" "$CHILD_B:childB"; do
    sid=${item%%:*}; kind=${item##*:}; out="/tmp/v240-$kind.json"
    code=$(curl -sL -o "$out" -w '%{http_code}' --max-time 20 "$BASE/api/ledger/shipments/$sid")
    check=$(check_replay "$out" "$kind")
    if [ "$code" = 200 ] && [ "$check" = "ok" ]; then
      ok "replay $kind — measurements/trust/marker/verification shape green"
    else
      bad "replay $kind — code=$code check=$check"
    fi
  done

  check=$(lineage_check /tmp/v240-parent.json)
  [ "$check" = "ok" ] && ok "lineage — parent split children 250/150 SPLIT_FROM" || bad "lineage — $check"

  leak=$(python3 - <<'PY' 2>/dev/null
import json,re
blob=''
for n in ('parent','childA','childB'):
    try:
        d=json.load(open(f'/tmp/v240-{n}.json'))
        blob += json.dumps({'lineage':d.get('lineage'),'measurements':d.get('measurements')})
    except Exception: pass
print('leak' if re.search(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tenant|operationEventRef|x-sig|privateKey',blob,re.I) else 'clean')
PY
)
  [ "$leak" = "clean" ] && ok "leak sweep — public replay measurement/lineage blocks clean" || bad "leak sweep — internal/secret-shaped field visible"

  code=$(curl -sL -o /tmp/v240-seq6.json -w '%{http_code}' --max-time 20 "$BASE/api/v1/artifacts/$SEQ6")
  if [ "$code" = 200 ] && command -v bun >/dev/null 2>&1; then
    check=$(SEQ6="$SEQ6" SEQ5="$SEQ5" bun -e 'import{keccak256,stringToHex}from"viem";import{readFileSync}from"node:fs";const t=readFileSync("/tmp/v240-seq6.json","utf8");const o=JSON.parse(t);console.log([keccak256(stringToHex(t))===process.env.SEQ6,o.sequenceNumber===6,o.previousRecordHash===process.env.SEQ5].every(Boolean)?"ok":"bad")' 2>/dev/null)
    [ "$check" = "ok" ] && ok "seq6 positive ingest — public artifact digest/sequence/prevHash chain verified" \
      || bad "seq6 positive ingest — digest/chain check failed"
  else
    bad "seq6 positive ingest — artifact GET code=$code or bun missing"
  fi

  if command -v bun >/dev/null 2>&1 && [ -f "$EV/verify-measurement-artifacts.mts" ]; then
    if bun "$EV/verify-measurement-artifacts.mts" >/tmp/v240-artifacts.json 2>/tmp/v240-artifacts.err; then
      ap=$(jsonpy 'import json,sys; print(json.load(open(sys.argv[1])).get("allPass"))' /tmp/v240-artifacts.json)
      rows=$(jsonpy 'import json,sys; print(len(json.load(open(sys.argv[1])).get("rows",[])))' /tmp/v240-artifacts.json)
      [ "$ap" = "True" ] && [ "$rows" = "6" ] && ok "offline evidence — artifact chain 1→6 allPass" \
        || bad "offline evidence — allPass=$ap rows=$rows"
    else
      bad "offline evidence — verifier exited nonzero: $(tail -2 /tmp/v240-artifacts.err | head -c 120)"
    fi
  else
    skipit "offline evidence — bun or evidence verifier missing"
  fi

  code=$(curl -sL -D /tmp/v240-csp.h -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/api/v1/artifacts/$CSP_PROBE/bytes")
  csp=$(grep -i '^content-security-policy:' /tmp/v240-csp.h | tr -d '\r' | cut -d' ' -f2-)
  nosniff=$(grep -i '^x-content-type-options:' /tmp/v240-csp.h | tr -d '\r' | cut -d' ' -f2-)
  if [ "$code" = 200 ] && [ "$csp" = "sandbox" ] && [ "$nosniff" = "nosniff" ]; then
    ok "document bytes CSP — active MIME probe sandbox + nosniff"
  else
    bad "document bytes CSP — code=$code csp=${csp:-missing} nosniff=${nosniff:-missing}"
  fi

  neg=$(curl -sL -o /tmp/v240-negm.json -w '%{http_code}' --max-time 20 -X POST "$BASE/api/v1/measurements" -H 'content-type: application/json' -d '{}')
  grep -q 'MISSING_FIELDS' /tmp/v240-negm.json && [ "$neg" = 401 ] \
    && ok "measurement negative — unauthenticated POST typed 401 MISSING_FIELDS" \
    || bad "measurement negative — code=$neg body=$(head -c 100 /tmp/v240-negm.json)"
  neg=$(curl -sL -o /tmp/v240-nega.json -w '%{http_code}' --max-time 20 "$BASE/api/v1/artifacts/not-a-digest")
  grep -q 'INVALID_INPUT' /tmp/v240-nega.json && [ "$neg" = 400 ] \
    && ok "artifact negative — malformed digest typed 400 INVALID_INPUT" \
    || bad "artifact negative — code=$neg body=$(head -c 100 /tmp/v240-nega.json)"
  neg=$(curl -sL -o /tmp/v240-negs.json -w '%{http_code}' --max-time 20 "$BASE/api/ledger/shipments/not-a-real-240-owner-check")
  grep -q 'not_found' /tmp/v240-negs.json && [ "$neg" = 404 ] \
    && ok "replay negative — unknown shipment typed 404 not_found" \
    || bad "replay negative — code=$neg body=$(head -c 100 /tmp/v240-negs.json)"

  if command -v bun >/dev/null 2>&1 && [ -f "$EV/commitment-artifact-prodseed-split-a.json" ]; then
    ca=$(ARC_NETWORK=testnet ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.io timeout 60 bun scripts/verify-commitment-anchor.ts \
      "$EV/commitment-artifact-prodseed-split-a.json" \
      0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815 2>/dev/null | grep -o '"memoId": true\|"memoData": true\|"sealedField": true' | sort -u | wc -l)
    [ "$ca" = "3" ] && ok "anchor verify — split-a memoId/memoData/sealedField true" || bad "anchor verify — split-a partial ($ca/3)"
  else
    skipit "anchor verify — bun or split-a evidence artifact missing"
  fi

  if [ "$MUTATIONS" = "1" ]; then
    mutation_check
  else
    skipit "document write roundtrip — rerun with --with-mutations (one OWNER-TEST artifact)"
  fi
}

mutation_check() {
  command -v bun >/dev/null 2>&1 || { skipit "document write roundtrip — bun missing"; return; }
  tmp_helper="scripts/.verify-epic-240-mutate.$$.mts"
  cat > "$tmp_helper" <<'TS'
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createHash, randomBytes } from "node:crypto";
const base = process.env.VERIFY_BASE!;
const run = process.env.VERIFY_RUN!;
const path = "/api/v1/documents";
const account = privateKeyToAccount(generatePrivateKey());
const text = `OWNER-TEST EPIC-240 document verification ${run}\n`;
const bytes = new TextEncoder().encode(text);
const sha = createHash("sha256").update(bytes).digest("hex");
const artifact = {
  schema: "document-artifact/1",
  documentType: "supply-chain.owner-verify",
  contentDigest: { algorithm: "sha256", value: `0x${sha}` },
  uri: `https://agentbadge.xyz/owner-test/${run}`,
  mimeType: "text/plain",
  issuer: { type: "ORGANIZATION", externalReferences: [{ namespace: "eip155:5042002", referenceType: "wallet", value: account.address }] },
  issuedAt: new Date().toISOString(),
};
const body = JSON.stringify({ artifact, bytesBase64: Buffer.from(bytes).toString("base64") });
const timestamp = Math.floor(Date.now() / 1000);
const nonce = randomBytes(12).toString("hex");
const bodyHash = createHash("sha256").update(body).digest("hex");
const challenge = ["agentbadge-access:v2",`wallet:${account.address.toLowerCase()}`,`method:POST`,`path:${path}`,`timestamp:${timestamp}`,`nonce:${nonce}`,`bodyHash:${bodyHash}`,"aud:agentbadge-access-api"].join("\n");
const sig = await account.signMessage({ message: challenge });
const res = await fetch(base + path, { method: "POST", headers: { "content-type":"application/json", "x-wallet":account.address, "x-timestamp":String(timestamp), "x-nonce":nonce, "x-sig":sig }, body });
const responseText = await res.text();
let json: any = {}; try { json = JSON.parse(responseText); } catch {}
const digest = typeof json.artifactDigest === "string" ? json.artifactDigest : "";
let bytesRoundtrip = false, csp = "";
if (digest) {
  const got = await fetch(`${base}/api/v1/artifacts/${digest}/bytes`);
  csp = got.headers.get("content-security-policy") ?? "";
  bytesRoundtrip = Buffer.from(await got.arrayBuffer()).toString("utf8") === text;
}
console.log(JSON.stringify({ status: res.status, ok: json.ok === true, duplicate: json.duplicate === true, artifactDigest: digest, bytesRoundtrip, csp, errorCode: json.code ?? json.error?.code ?? "" }));
TS
  VERIFY_BASE="$BASE" VERIFY_RUN="$RUN" bun "$tmp_helper" >/tmp/v240-mutate.json 2>/tmp/v240-mutate.err
  mut_rc=$?
  rm -f "$tmp_helper"
  if [ "$mut_rc" -ne 0 ]; then
    bad "document write roundtrip — helper failed: $(tail -2 /tmp/v240-mutate.err | head -c 140)"
    return
  fi
  read st okflag round csp err <<EOF2
$(python3 - <<'PY' 2>/dev/null
import json
try:
 d=json.load(open('/tmp/v240-mutate.json'))
 print(d.get('status'),str(d.get('ok')).lower(),str(d.get('bytesRoundtrip')).lower(),d.get('csp',''),d.get('errorCode',''))
except Exception: print('0 false false  helper-parse-error')
PY
)
EOF2
  if { [ "$st" = "201" ] || [ "$st" = "200" ]; } && [ "$okflag" = "true" ] && [ "$round" = "true" ] && [ "$csp" = "sandbox" ]; then
    ok "document write roundtrip — OWNER-TEST upload accepted, exact bytes read back sandboxed"
  else
    bad "document write roundtrip — status=$st ok=$okflag roundtrip=$round csp=$csp err=$err"
  fi
}

local_checks() {
  echo "── local regression/evidence checks (cwd: $(pwd))"
  if ! command -v bun >/dev/null 2>&1; then
    skipit "local — bun missing"
    return
  fi
  if bash -n scripts/verify-epic-240.sh; then ok "shell syntax — verify-epic-240.sh parses"; else bad "shell syntax — bash -n failed"; fi
  if bun "$EV/verify-measurement-artifacts.mts" >/tmp/v240-local-artifacts.json 2>/tmp/v240-local-artifacts.err; then
    ok "offline evidence verifier — artifact chain executable locally"
  else
    bad "offline evidence verifier — $(tail -2 /tmp/v240-local-artifacts.err | head -c 120)"
  fi
  if bunx vitest run \
    tests/process/measurement-canonical.test.ts \
    tests/process/measurement-api.test.ts \
    tests/process/measurement-ingest-chain.test.ts \
    tests/process/measurement-trust-ingest.test.ts \
    tests/process/document-api.test.ts \
    tests/process/document-evidence-integration.test.ts \
    tests/supply-chain/replay-measurements.test.ts >/tmp/v240-tests.log 2>&1; then
    ok "focused regressions — measurement/document/replay suites green"
  else
    bad "focused regressions — see /tmp/v240-tests.log: $(tail -5 /tmp/v240-tests.log | head -c 180)"
  fi
  if bunx vitest run tests/process/measurement-lineage-e2e-dogfood.test.ts >/tmp/v240-e2e.log 2>&1; then
    ok "dogfood subprocess — measurement lineage e2e green"
  else
    bad "dogfood subprocess — see /tmp/v240-e2e.log: $(tail -5 /tmp/v240-e2e.log | head -c 180)"
  fi
  if [ "$MUTATIONS" = "1" ]; then
    if grep -q '^DEVIN_TEST_MEASUREMENT_DEVICE_KEY=' .env 2>/dev/null; then
      skipit "live measurement signing — intentionally not run by owner script; use measurement-lineage e2e dogfood for controlled live writes"
    else
      skipit "live measurement signing — DEVIN_TEST_MEASUREMENT_DEVICE_KEY absent (authed branch honest skip)"
    fi
  fi
}

case "$MODE" in
  prod) prod_checks ;;
  local) local_checks ;;
  all) local_checks; prod_checks ;;
esac

echo "── summary: $pass PASS / $fail FAIL / $skip SKIP"
[ "$fail" = "0" ] || exit 1
