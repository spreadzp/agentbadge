#!/usr/bin/env bash
# verify-epic-241.sh — EPIC-241 software conformance owner verification.
#
#   scripts/verify-epic-241.sh prod    read-only checks against public git-visible evidence (default)
#   scripts/verify-epic-241.sh local   offline evidence checks + focused conformance tests
#   scripts/verify-epic-241.sh all     both
#
# EPIC-241 is a library/test-only slice: it adds NO runtime endpoints, so there
# is no mutation mode by design (do not invent writes to match a template).
# PASS/FAIL/SKIP per line; exit 1 when any FAIL. No deploys, migrations, restarts.

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

MODE="prod"
for a in "$@"; do
  case "$a" in
    prod|local|all) MODE="$a" ;;
    -h|--help) sed -n '1,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

EV="docs/EPIC-241/evidence"
RAW="https://raw.githubusercontent.com/spreadzp/agentbadge/main/docs/EPIC-241/evidence"
EXP_COMMITMENT="0x67ccdfe2d551b92d326d2132315953ceebf61d228a3ab3ff2045ec8b568a2c53"
EXP_ARTIFACT="0xbd2c56640b1bdeb2b13c19796d0f7773f72f6b56620a39cca5a7048abcd16d10"
EXP_EVIDENCE_ROOT="0xd3fa7e4f10256dddea06fdf55ef0eb3592efcd0dd55290cfa9bc39ca13abf492"

pass=0; fail=0; skip=0
ok()   { pass=$((pass+1)); echo "PASS $1"; }
bad()  { fail=$((fail+1)); echo "FAIL $1"; }
skipit(){ skip=$((skip+1)); echo "SKIP $1"; }

check_report() { # check_report <file> — PASS criteria + expected digests
  python3 - "$1" "$EXP_COMMITMENT" "$EXP_ARTIFACT" "$EXP_EVIDENCE_ROOT" <<'PY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print('parse-error'); raise SystemExit
out=[]
out.append('overall-pass' if d.get('overall')=='PASS' else 'overall-not-pass')
crit=d.get('criteria') or []
out.append('criteria-8-green' if len(crit)==8 and all((c.get('status') or c.get('result'))=='PASS' for c in crit) else f'criteria-bad(n={len(crit)})')
out.append('synthetic-marked' if d.get('synthetic') is True else 'synthetic-marker-missing')
rc=d.get('releaseCommitment') or {}
ca=d.get('commitmentArtifact') or {}
blob=json.dumps(d)
for name,exp in (('commitmentId',sys.argv[2]),('artifactHash',sys.argv[3]),('evidenceRoot',sys.argv[4])):
    out.append(f'{exp[:14]}-present' if exp in blob else f'{exp[:14]}-MISSING')
print(' '.join(out))
PY
}

check_negatives() { # check_negatives <file>
  python3 - "$1" <<'PY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print('parse-error'); raise SystemExit
cases=d.get('cases') or d.get('negativeCases') or []
if isinstance(d,list): cases=d
want={'ci-fail':'NO_ACCEPTING_VERDICT','review-reject':'TRANSITION_NOT_ALLOWED','release-evidence-mismatch':'EVIDENCE_MISMATCH','unknown-committer':'ACTOR_UNRESOLVED'}
res=[]
for key,code in want.items():
    hit=[c for c in cases if key in json.dumps(c)]
    if not hit: res.append(f'{key}-missing'); continue
    c=hit[0]
    blob=json.dumps(c)
    okc=code in blob and ('"candidateCreated":false' in blob.replace(' ','') or c.get('candidateCreated') is False)
    res.append(f'{key}-ok' if okc else f'{key}-bad')
print(' '.join(res))
PY
}

check_anchor() { # check_anchor <file> — honesty: mock-only, no chain claim
  python3 - "$1" <<'PY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print('parse-error'); raise SystemExit
a=d.get('localAnchor') or d
mode=a.get('mode'); bn=str(a.get('blockNumber',''))
if mode=='mock-send-no-chain' and bn=='0': print('honest-local-anchor')
else: print(f'bad mode={mode} blockNumber={bn}')
PY
}

evidence_checks() { # evidence_checks <base-dir-or-url> <local|remote>
  local base="$1" kind="$2"
  local r n a
  if [ "$kind" = local ]; then
    [ -f "$base/software-conformance-report.json" ] && r="$base/software-conformance-report.json" || { bad "evidence files missing in $base"; return; }
    n="$base/software-negative-cases.json"; a="$base/software-conformance-anchor.json"
  else
    r=$(mktemp); n=$(mktemp); a=$(mktemp)
    curl -fsS --max-time 20 "$base/software-conformance-report.json" -o "$r" \
      && curl -fsS --max-time 20 "$base/software-negative-cases.json" -o "$n" \
      && curl -fsS --max-time 20 "$base/software-conformance-anchor.json" -o "$a" \
      || { bad "public evidence fetch ($base)"; rm -f "$r" "$n" "$a"; return; }
  fi
  local out
  out=$(check_report "$r")
  case "$out" in
    *overall-pass*criteria-8-green*synthetic-marked*present*present*present*) ok "conformance report overall PASS, 8 criteria, expected digests" ;;
    *) bad "conformance report ($out)" ;;
  esac
  out=$(check_negatives "$n")
  case "$out" in
    *ci-fail-ok*review-reject-ok*release-evidence-mismatch-ok*unknown-committer-ok*) ok "negative cases: 4 distinct typed rejections, no candidates" ;;
    *) bad "negative cases ($out)" ;;
  esac
  out=$(check_anchor "$a")
  [ "$out" = "honest-local-anchor" ] && ok "anchor honesty: mock-send-no-chain, blockNumber 0, no chain claim" || bad "anchor honesty ($out)"
  [ "$kind" = remote ] && rm -f "$r" "$n" "$a"
}

prod_checks() {
  echo "== prod mode: public git-visible evidence (no runtime endpoints exist for EPIC-241) =="
  evidence_checks "$RAW" remote
  v=$(mktemp)
  if curl -fsS --max-time 20 "$RAW/devin-prod-verify-2026-12-03.md" -o "$v"; then
    grep -q 'Overall verdict: PARTIAL' "$v" && grep -q 'remediation of F1' "$v" \
      && ok "cloud verification report published incl. F1 remediation note" \
      || bad "cloud verification report content unexpected"
  else
    bad "cloud verification report fetch"
  fi
  rm -f "$v"
  skipit "mutation mode — none exists by design: EPIC-241 adds no runtime write endpoint"
  skipit "live chain anchor — intentionally absent: software anchor is local-only (mock-send-no-chain)"
}

local_checks() {
  echo "== local mode: offline evidence + focused conformance tests =="
  evidence_checks "$EV" local
  if [ -d "$EV/fixture-corpus-snapshot" ]; then
    if grep -rqiE 'shipment|custody|batch|econ-events' "$EV/fixture-corpus-snapshot" --include='*.json' 2>/dev/null; then
      bad "fixture corpus isolation: supply-chain term found"
    else
      ok "fixture corpus isolation: no supply-chain/econ-events terms"
    fi
    grep -rq 'fixture:software:' "$EV/fixture-corpus-snapshot" && ok "fixture actors carry fixture:software: prefix" || bad "fixture actor prefix missing"
  else
    bad "fixture-corpus-snapshot missing"
  fi
  if grep -rqiE 'BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY|mnemonic|x-sig' "$EV" --include='*.json' 2>/dev/null; then
    bad "leak scan: secret-shaped material in evidence"
  else
    ok "leak scan: no private keys/x-sig/capability contents in evidence"
  fi
  if command -v bunx >/dev/null 2>&1; then
    if bunx vitest run tests/process/software tests/config/system-actors.test.ts --reporter=dot >/tmp/verify-241-tests.log 2>&1; then
      ok "focused tests: software conformance + negatives + system-actors green"
    else
      bad "focused tests failing (see /tmp/verify-241-tests.log)"
    fi
  else
    skipit "focused tests — bunx not available"
  fi
}

case "$MODE" in
  prod) prod_checks ;;
  local) local_checks ;;
  all) prod_checks; local_checks ;;
esac

echo "---"
echo "PASS=$pass FAIL=$fail SKIP=$skip"
[ "$fail" -eq 0 ]
