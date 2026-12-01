#!/usr/bin/env bash
# fetch-mmf-draft-v05.sh — vendor the Mandata MMF v0.5-clamp DRAFT corpus
# into tests/conformance/mmf/draft-v05-clamp/, pinned to a commit SHA.
#
# Pin policy (EPIC-263, D-263-Q6): SHA pin, NEVER branch-head — the draft
# was frozen at a91b7f4 (DM 2026-11-23 15:28). Re-pin only on a new
# freeze notice from the thread.
#
# Usage:
#   scripts/fetch-mmf-draft-v05.sh [commit-sha]   # default: 2169f33
#   (prior frozen pin a91b7f4; re-pin on upstream move, DM 2026-12-01)
#
# Effects:
#   1. fetches the 3 draft files via gh api at the pinned sha
#   2. rewrites MANIFEST.json (commit_sha, fetched_at, per-file sha256)
#   3. prints git-style diff so the update is reviewable
set -euo pipefail

SHA="${1:-2169f33}"
REPO="ashedrack/mandata"
DEST="tests/conformance/mmf/draft-v05-clamp"

# Run from repo root (hackathon/server) regardless of caller cwd.
cd "$(dirname "$0")/.."

mkdir -p "$DEST"

declare -A MAP=(
  ["mmf-v0.5-clamp-proposal.md"]="spec/drafts/mmf-v0.5-clamp-proposal.md"
  ["clamp-core.json"]="spec/drafts/vectors/clamp-core.json"
  ["clamp-delegation.json"]="spec/drafts/vectors/clamp-delegation.json"
  ["clamp-credential.json"]="spec/drafts/vectors/clamp-credential.json"
  ["clamp-evidence.json"]="spec/drafts/vectors/clamp-evidence.json"
  # base-corpus files vendored at the same ref — they moved on the
  # draft branch only (D19 added, E03 regenerated); the published
  # v0.4.24 corpus under vectors/ stays pinned to the tag.
  ["delegation.json"]="spec/vectors/delegation.json"
  ["evidence.json"]="spec/vectors/evidence.json"
)

echo ">> fetching $REPO @ $SHA"
for dst in "${!MAP[@]}"; do
  src="${MAP[$dst]}"
  gh api "repos/$REPO/contents/$src?ref=$SHA" --jq '.content' | base64 -d > "$DEST/$dst"
  echo "   $src -> $DEST/$dst"
done

FETCHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
cd "$DEST"
python3 - "$SHA" "$FETCHED_AT" <<'PY'
import hashlib, json, sys
sha, at = sys.argv[1], sys.argv[2]
names = [
    "mmf-v0.5-clamp-proposal.md",
    "clamp-core.json",
    "clamp-delegation.json",
    "clamp-credential.json",
    "clamp-evidence.json",
    "delegation.json",
    "evidence.json",
]
files = {n: hashlib.sha256(open(n, "rb").read()).hexdigest() for n in names}
manifest = {
    "upstream": "ashedrack/mandata",
    "branch": "draft/v0.5-clamp",
    "commit_sha": sha,
    "fetched_at": at,
    "draft_version": "mmf-v0.5-draft",
    "note": "Re-pinned 2169f33 (DM 2026-12-01: moxclaw mutation run, KC01 bounds_hash pin, E03 regen §5.6, +K17-20/KD06, +D19 base-corpus). Prior frozen pin: a91b7f4.",
    "files": files,
    "upstream_paths": {
        "mmf-v0.5-clamp-proposal.md": "spec/drafts/mmf-v0.5-clamp-proposal.md",
        "clamp-core.json": "spec/drafts/vectors/clamp-core.json",
        "clamp-delegation.json": "spec/drafts/vectors/clamp-delegation.json",
        "clamp-credential.json": "spec/drafts/vectors/clamp-credential.json",
        "clamp-evidence.json": "spec/drafts/vectors/clamp-evidence.json",
        "delegation.json": "spec/vectors/delegation.json (branch state — D19; NOT the v0.4.24 tag)",
        "evidence.json": "spec/vectors/evidence.json (branch state — E03 regenerated; NOT the v0.4.24 tag)",
    },
    "generated": {
        "golden-evidence-clamped.json": "produced by OUR mmf-canon §6 implementation (offer accepted DM 15:28). Provenance only — upstream now ships its own KE01-03 in clamp-evidence.json; conformance is checked against THEIR records."
    },
}
open("MANIFEST.json", "w").write(json.dumps(manifest, indent=2) + "\n")
for n, h in files.items():
    print(f"{h}  {n}")
PY

cd - >/dev/null
git diff --stat -- "$DEST" || true
git status --short -- "$DEST"
