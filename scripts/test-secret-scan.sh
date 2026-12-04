#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/secret-scan.sh
. "$ROOT/scripts/lib/secret-scan.sh"

failures=0

expect_blocked() {
  local name="$1"
  local text="$2"
  local out
  out="$(scan_secret_blob "$text")"
  if [ -z "$out" ]; then
    printf 'FAIL expected blocked: %s\n' "$name"
    failures=1
  else
    printf 'ok blocked: %s\n' "$name"
  fi
}

expect_allowed() {
  local name="$1"
  local text="$2"
  local out
  out="$(scan_secret_blob "$text")"
  if [ -n "$out" ]; then
    printf 'FAIL expected allowed: %s\n%s\n' "$name" "$out"
    failures=1
  else
    printf 'ok allowed: %s\n' "$name"
  fi
}

H1="0x$(printf '1%.0s' {1..64})"
H2="0x$(printf '2%.0s' {1..64})"
H3="0x$(printf '3%.0s' {1..64})"
H4="0x$(printf '4%.0s' {1..64})"
H5="0x$(printf '5%.0s' {1..64})"
HA="0x$(printf 'a%.0s' {1..64})"
HB="0x$(printf 'b%.0s' {1..64})"
HC="0x$(printf 'c%.0s' {1..64})"
HD="0x$(printf 'd%.0s' {1..64})"
HE="0x$(printf 'e%.0s' {1..64})"
HF="0x$(printf 'f%.0s' {1..64})"
HARDHAT0='0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
FAKE_LIVE_TOKEN='sk_live_0123456789'
FAKE_LIVE_TOKEN+='abcdef'
PEM_MARKER='-----BEGIN '
PEM_MARKER+='PRIVATE KEY'
PEM_MARKER+='-----'

expect_blocked 'private key hex assignment' "PRIVATE_KEY=$H1"
expect_blocked 'env-style token assignment' "API_TOKEN=$H2"
expect_blocked 'seed assignment' "seed=$H3"
expect_blocked 'seed phrase assignment' "SEED_PHRASE=$H4"
expect_blocked 'transport x-sig value' "x-sig: $H5"
expect_blocked 'generic key assignment' "KEY=$HA"
expect_blocked 'signer key assignment' "SIGNER_KEY=$HB"
expect_blocked 'live-token strong pattern' "$FAKE_LIVE_TOKEN"
expect_blocked 'PEM private key marker' "$PEM_MARKER"

expect_allowed 'public tx hash' "txHash: $HB"
expect_allowed 'public signer identifier' "signer: $HC"
expect_allowed 'public artifact key digest' "artifact_key: $HD"
expect_allowed 'digest key public evidence' "digest key: $HE"
expect_allowed 'prodseed project marker' "prodseed: $HF"
expect_allowed 'seed-only project marker' "seed-only: $H1"
expect_allowed 'bare public hex digest' "canonical digest $H2"
expect_allowed 'public key identifier' "PUBLIC_KEY=$H3"
expect_allowed 'hardhat fixture allowlist' "PRIVATE_KEY=$HARDHAT0"
expect_allowed 'inline reviewed exception' "PRIVATE_KEY=$H1 # secret-scan:allow"

if [ "$failures" -ne 0 ]; then
  echo 'secret scan fixtures failed' >&2
  exit 1
fi

echo 'secret scan fixtures passed'
