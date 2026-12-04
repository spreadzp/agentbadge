#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

expected='.githooks'
actual="$(git config --get core.hooksPath || true)"
if [ "$actual" != "$expected" ]; then
  printf 'ERROR: core.hooksPath=%q, expected %q\n' "$actual" "$expected" >&2
  printf 'Fix: git config core.hooksPath .githooks\n' >&2
  exit 1
fi

canonical='.githooks/pre-commit'
if [ ! -x "$canonical" ]; then
  printf 'ERROR: %s is missing or not executable\n' "$canonical" >&2
  exit 1
fi

git_dir="$(git rev-parse --absolute-git-dir)"
copy="$git_dir/hooks/pre-commit"
if [ -f "$copy" ] && ! cmp -s "$canonical" "$copy"; then
  printf 'ERROR: stale divergent hook copy at %s\n' "$copy" >&2
  printf 'Canonical hook: %s. Move the stale copy aside or replace it only after reviewing the diff.\n' "$canonical" >&2
  exit 1
fi

printf 'hooks setup ok: core.hooksPath=%s, canonical=%s\n' "$actual" "$canonical"
