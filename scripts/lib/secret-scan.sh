#!/usr/bin/env bash
# Shared secret-scanning primitives for the pre-commit hook and fixture tests.
# The scanner intentionally separates strong secret patterns from heuristic
# 64-hex context matches so public tx/artifact identifiers do not become
# secret-scanning casualties.

STRONG_RE='-----BEGIN [A-Z ]*PRIVATE KEY-----|sk_live_[0-9a-zA-Z]{16,}|sk_test_[0-9a-zA-Z]{16,}|rk_live_[0-9a-zA-Z]{16,}|whsec_[0-9a-zA-Z]{16,}|agb_[0-9a-zA-Z_-]{20,}|gh[pousr]_[0-9a-zA-Z]{20,}|github_pat_[0-9a-zA-Z_]{20,}|glpat-[0-9a-zA-Z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9a-zA-Z-]{10,}|302e020100300506032b657004220420[0-9a-fA-F]{64}'
HEX_RE='0x[0-9a-fA-F]{64}'

# Explicit secret contexts. `signer` is deliberately absent: signer addresses
# and signer-side public identifiers are not private key material.
SECRET_CONTEXT_RE='private|secret|mnemonic|credential|password|passwd|deployer|token|api[_-]?key'
TRANSPORT_CONTEXT_RE='x-sig|signature-header|authorization|bearer'

# `seed` is sensitive only when it behaves like seed material: assignment,
# seed_phrase, seed phrase, or a standalone seed field. This avoids prodseed,
# seeded, and seed-only project markers.
SEED_ASSIGNMENT_RE='(^|[^A-Za-z0-9])seed([[:space:]]*[:=]|[[:space:]]+phrase[[:space:]]*[:=]|_[A-Za-z0-9]*[[:space:]]*[:=]|$)'

# A generic *_key/key assignment with a 64-hex value is suspicious, unless the
# same line explicitly classifies it as a public identifier/artifact/digest.
GENERIC_KEY_ASSIGNMENT_RE='(^|[^A-Za-z0-9])(key|[A-Za-z0-9_]*_key)[[:space:]]*[:=]'
PUBLIC_HEX_CONTEXT_RE='tx|transaction|hash|digest|artifact|address|public|canonical|manifest|receipt|evidence'

# Well-known fixtures already in history / canonical doc examples:
# hardhat accounts #0/#1, all-zero placeholder, repeated-hex test key,
# testnet Hedera key (create-market-topic.ts), fake agb_/sk_live_/AKIA values.
ALLOW_RE='0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80|0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d|0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789|0x0{64}|302e020100300506032b6570042204207a1808c14f6e11817bc7c1b3ab9aa86bef1883e7da58046f8ab84021c30bfce7|agb_deadbeef|sk_live_abcdef|AKIAIOSFODNN7EXAMPLE'

# scan_secret_blob <text>
# Prints matching lines, preserving the original line number prefix.
scan_secret_blob() {
  local blob="$1"
  local strong_hits hex_lines context_hits generic_hits combined

  strong_hits=$(printf '%s' "$blob" | grep -nIE -e "$STRONG_RE" | grep -v -e 'secret-scan:allow' | grep -vE -e "$ALLOW_RE" || true)
  hex_lines=$(printf '%s' "$blob" | grep -nIE -e "$HEX_RE" | grep -v -e 'secret-scan:allow' | grep -vE -e "$ALLOW_RE" || true)

  context_hits=""
  generic_hits=""
  if [ -n "$hex_lines" ]; then
    context_hits=$(printf '%s\n' "$hex_lines" | grep -iE -e "$SECRET_CONTEXT_RE" -e "$TRANSPORT_CONTEXT_RE" -e "$SEED_ASSIGNMENT_RE" || true)
    generic_hits=$(printf '%s\n' "$hex_lines" | grep -iE -e "$GENERIC_KEY_ASSIGNMENT_RE" | grep -viE -e "$PUBLIC_HEX_CONTEXT_RE" || true)
  fi

  combined=$(printf '%s\n%s\n%s\n' "$strong_hits" "$context_hits" "$generic_hits" | awk 'NF && !seen[$0]++')
  printf '%s' "$combined"
}
