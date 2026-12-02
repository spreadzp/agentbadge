#!/usr/bin/env bash
#
# Deploy to Fly.io with build-args (APP_VERSION, GIT_COMMIT, BUILD_DATE).
#
# Usage:
#   ./scripts/deploy.sh          # deploy with auto-detected values
#   bun run deploy               # same via package.json
#
# Safety policy (prod DB migrations):
# - packages/database must be clean and on main (override only consciously:
#   ALLOW_DIRTY_DATABASE=1 / ALLOW_NONMAIN_DATABASE=1)
# - server checkout should be clean main; worktree deploys require
#   ALLOW_WORKTREE_DEPLOY=1, dirty deploys require ALLOW_DIRTY_DEPLOY=1
# - deploy/database sync diff must be committed before deploy
# - post-deploy verifies exactly one started app machine in ams

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."
SERVER_ROOT="$PWD"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

warn() {
  echo "WARNING: $*" >&2
}

# ── Deploy provenance guard ─────────────────────────────────────────
# Incidents of 2026-12-01 (the prisma migration divergence AND the
# worktree deploy that overwrote a published blog article for ~1.5h)
# both traced to `flyctl deploy` runs from divergent worktrees/dirty
# checkouts. Rule since then: deploys happen ONLY from a clean checkout
# exactly at origin/main HEAD. Emergency bypass: DEPLOY_PROVENANCE_BYPASS=1
# — loud on purpose, it re-creates the exact risk this guard exists for.
if [ "${DEPLOY_PROVENANCE_BYPASS:-0}" = "1" ]; then
  echo "⚠️  [deploy] PROVENANCE GUARD BYPASSED — you are re-creating the 2026-12-01 incident risk"
elif ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "❌ [deploy] not a git checkout — refusing to deploy" >&2; exit 1
else
  git fetch origin main --quiet 2>/dev/null || echo "⚠️  [deploy] git fetch failed — using stale origin/main ref"
  MAIN_HEAD="$(git rev-parse origin/main 2>/dev/null || echo unknown)"
  HEAD_NOW="$(git rev-parse HEAD)"
  if [ "$HEAD_NOW" != "$MAIN_HEAD" ]; then
    echo "❌ [deploy] HEAD ($HEAD_NOW) is not origin/main ($MAIN_HEAD)." >&2
    echo "   Merge to main first, deploy second. See MIGRATION-DIVERGENCE-REPORT.md." >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "❌ [deploy] dirty working tree — refusing to deploy. Uncommitted files:" >&2
    git status --porcelain | head -10 >&2
    exit 1
  fi
  echo "✓ [deploy] provenance: clean checkout at origin/main HEAD"
fi

# ── Auto-detect build-args ──────────────────────────────────────────

APP_VERSION="${APP_VERSION:-$(node -p "require('./package.json').version")}"
GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%d)}"

echo "Deploying with:"
echo "  APP_VERSION=${APP_VERSION}"
echo "  GIT_COMMIT=${GIT_COMMIT}"
echo "  BUILD_DATE=${BUILD_DATE}"
echo "  SERVER_ROOT=${SERVER_ROOT}"
echo ""

# ── CI mode ─────────────────────────────────────────────────────────
# GitHub Actions checks out a detached HEAD without the sibling
# packages/database repo. In CI the committed deploy/database mirror is
# the migration source of truth; local deploys sync it from the live
# package. Detect once, branch below.
CI_MODE=0
if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  CI_MODE=1
  echo "[deploy] CI mode (GitHub Actions) — using committed deploy/database mirror"
fi

# ── Locate canonical packages/database ──────────────────────────────
# Canonical server layout is <workspace>/hackathon/server; worktrees are
# <workspace>/wt-*. Walk upward instead of hardcoding ../../packages/database —
# the old relative path silently skipped migration sync in worktrees.
find_db_package() {
  local dir="$SERVER_ROOT"
  local i
  for i in 1 2 3 4 5; do
    if [ -d "$dir/packages/database" ]; then
      printf '%s\n' "$dir/packages/database"
      return 0
    fi
    dir="$(dirname "$dir")"
  done
  return 1
}

DB_PACKAGE="${DATABASE_PACKAGE_DIR:-}"
if [ -z "$DB_PACKAGE" ]; then
  DB_PACKAGE="$(find_db_package 2>/dev/null)" || DB_PACKAGE=""
fi
if [ -z "$DB_PACKAGE" ]; then
  if [ "$CI_MODE" = "1" ]; then
    echo "[deploy] packages/database not present in CI checkout — mirror verification mode"
  else
    fail "packages/database not found above $SERVER_ROOT; set DATABASE_PACKAGE_DIR"
  fi
else
  [ -d "$DB_PACKAGE" ] || fail "DATABASE_PACKAGE_DIR does not exist: $DB_PACKAGE"
  echo "Using database package: $DB_PACKAGE"
fi

# ── DB repo safety: prod migrations must come from clean main ───────
if [ -n "$DB_PACKAGE" ] && git -C "$DB_PACKAGE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  DB_BRANCH="$(git -C "$DB_PACKAGE" branch --show-current 2>/dev/null || true)"
  DB_DIRTY="$(git -C "$DB_PACKAGE" status --porcelain 2>/dev/null || true)"
  if [ "$DB_BRANCH" != "main" ] && [ "${ALLOW_NONMAIN_DATABASE:-0}" != "1" ]; then
    fail "packages/database is on branch '$DB_BRANCH', not main. Merge first or set ALLOW_NONMAIN_DATABASE=1 consciously."
  fi
  if [ -n "$DB_DIRTY" ] && [ "${ALLOW_DIRTY_DATABASE:-0}" != "1" ]; then
    git -C "$DB_PACKAGE" status --short >&2 || true
    fail "packages/database is dirty. Commit/merge migration work first or set ALLOW_DIRTY_DATABASE=1 consciously."
  fi
fi

# ── Runtime/migration version coupling ──────────────────────────────
# release_command migrates prod to the contract graph from packages/database,
# while the app runtime verifies the marker against the npm-pinned
# @agentbadge/database contract. If those versions diverge, a deploy can
# migrate prod forward and boot an app whose runtime contract is behind.
SERVER_DB_PIN="$(node -p "require('./package.json').dependencies['@agentbadge/database'] || ''" 2>/dev/null || true)"
if [ -n "$DB_PACKAGE" ]; then
  DB_PACKAGE_VERSION="$(node -p "require('$DB_PACKAGE/package.json').version" 2>/dev/null || true)"
else
  # CI mode: the committed mirror is the migration source of truth — the
  # same coupling rule applies to its version.
  DB_PACKAGE_VERSION="$(node -p "require('./deploy/database/package.json').version" 2>/dev/null || true)"
fi
if [ -n "$SERVER_DB_PIN" ] && [ -n "$DB_PACKAGE_VERSION" ] && [ "$SERVER_DB_PIN" != "$DB_PACKAGE_VERSION" ] && [ "${ALLOW_DATABASE_PACKAGE_SKEW:-0}" != "1" ]; then
  fail "@agentbadge/database pin mismatch: server=$SERVER_DB_PIN, packages/database=$DB_PACKAGE_VERSION. Publish+bump the server pin first, or set ALLOW_DATABASE_PACKAGE_SKEW=1 only after proving the contract hash is unchanged."
fi

# ── Server checkout safety (bypass-mode fallback) ──────────────────
# When the provenance guard is active it already enforces clean tree at
# origin/main — these checks only add signal in DEPLOY_PROVENANCE_BYPASS=1
# mode. Detached HEAD is normal in CI and must not trip this block.
if [ "${DEPLOY_PROVENANCE_BYPASS:-0}" = "1" ]; then
SERVER_BRANCH="$(git branch --show-current 2>/dev/null || true)"
SERVER_DIRTY="$(git status --porcelain 2>/dev/null || true)"
if [ "$SERVER_BRANCH" != "main" ]; then
  AHEAD_BEHIND="$(git rev-list --left-right --count main...HEAD 2>/dev/null || echo '? ?')"
  MAIN_ONLY="$(printf '%s' "$AHEAD_BEHIND" | awk '{print $1}')"
  BRANCH_ONLY="$(printf '%s' "$AHEAD_BEHIND" | awk '{print $2}')"
  if [ "${ALLOW_WORKTREE_DEPLOY:-0}" != "1" ]; then
    fail "server checkout is branch '$SERVER_BRANCH' (ahead=${BRANCH_ONLY:-?}, behind-main=${MAIN_ONLY:-?}). Production deploys must come from merged main; use ALLOW_WORKTREE_DEPLOY=1 only as a conscious override."
  fi
  warn "deploying non-main server checkout '$SERVER_BRANCH' (ahead=${BRANCH_ONLY:-?}, behind-main=${MAIN_ONLY:-?}) because ALLOW_WORKTREE_DEPLOY=1"
fi
if [ -n "$SERVER_DIRTY" ] && [ "${ALLOW_DIRTY_DEPLOY:-0}" != "1" ]; then
  git status --short >&2 || true
  fail "server checkout is dirty. Commit/stash first or set ALLOW_DIRTY_DEPLOY=1 consciously."
fi
fi  # end bypass-only checkout safety

# ── Sync prisma migration assets → tracked deploy/database/ ─────────
# Migrations run on the fly release machine from /app/deploy/database
# (see fly.toml release_command). The dir is COMMITTED — CI checkouts must
# carry it too, so commit the diff after syncing schema/migration changes.
DEPLOY_DB="deploy/database"
if [ -z "$DB_PACKAGE" ]; then
  echo "[deploy] skipping mirror sync (no packages/database) — verifying committed mirror integrity"
  [ -f "$DEPLOY_DB/migrations/app/refs/db.json" ] || fail "committed mirror incomplete: $DEPLOY_DB/migrations/app/refs/db.json missing"
  [ -f "$DEPLOY_DB/src/prisma/contract.prisma" ] || fail "committed mirror incomplete: $DEPLOY_DB/src/prisma/contract.prisma missing"
else
command -v rsync >/dev/null 2>&1 || fail "rsync is required for deploy/database sync"
mkdir -p "$DEPLOY_DB/src"
# prisma db migrate needs the full emit output (contract.prisma + emitted
# contract.json/contract.d.ts/db.ts) — sync the whole dir, file-by-file
# copies kept hitting missing-artifact errors on the release machine.
rsync -a --delete "$DB_PACKAGE/src/prisma/" "$DEPLOY_DB/src/prisma/"
# Migration graph lives in migrations/: app/<name>/ edges + refs/db.json
# pointers + snapshots/<hash>/ contract snapshots. Without it prisma sees
# an empty graph and fails with MIGRATION.MARKER_MISMATCH.
rsync -a --delete "$DB_PACKAGE/migrations/" "$DEPLOY_DB/migrations/"
rsync -a "$DB_PACKAGE/package.json" "$DEPLOY_DB/"
cat > "$DEPLOY_DB/prisma.config.ts" <<'EOF'
import { definePrismaConfig } from '@prisma/cli-engine';
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config';

export default definePrismaConfig({
  orm: ormConfig({
    contract: './src/prisma/contract.prisma',
    db: { connection: process.env['DIRECT_URL'] ?? process.env['DATABASE_URL']! },
  }),
});
EOF
fi  # end mirror sync (local only)

MIRROR_DIFF="$(git status --porcelain -- "$DEPLOY_DB" 2>/dev/null || true)"
if [ -n "$MIRROR_DIFF" ] && [ "${ALLOW_UNCOMMITTED_MIGRATION_SYNC:-0}" != "1" ]; then
  printf '%s\n' "$MIRROR_DIFF" >&2
  fail "deploy/database sync produced uncommitted changes. Commit that diff first, or set ALLOW_UNCOMMITTED_MIGRATION_SYNC=1 only for a conscious emergency deploy."
fi

# ── Pre-deploy DB backup (deploy-triggered, slot-deduped) ──────────
# Policy: max one backup per slot (morning/noon/night) per day, only on
# days with deploys. Runs BEFORE migrations touch anything. Non-blocking:
# a wireguard blip must not cancel a deploy, but the warning is loud.
if [ -x "scripts/backup-db.sh" ]; then
  scripts/backup-db.sh --if-due || echo "⚠️  [deploy] DB backup FAILED — deploy continues, but prod has no fresh restore point"
else
  warn "scripts/backup-db.sh missing or not executable — deploy continues without a fresh restore point"
fi

# Mirror sync must be a no-op on a properly committed main — if it
# produced a diff, the mirror was never committed. Commit it first;
# deploying with uncommitted migration assets is exactly how the
# 2026-12-01 divergence started.
if [ "${DEPLOY_PROVENANCE_BYPASS:-0}" != "1" ] && [ -n "$(git status --porcelain)" ]; then
  echo "❌ [deploy] mirror sync produced uncommitted changes — commit them to main first:" >&2
  git status --porcelain | head -10 >&2
  exit 1
fi

# ── Deploy ──────────────────────────────────────────────────────────

flyctl deploy \
  --build-arg "APP_VERSION=${APP_VERSION}" \
  --build-arg "GIT_COMMIT=${GIT_COMMIT}" \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  "$@"

# ── Post-deploy verification ────────────────────────────────────────
if [ "${SKIP_POST_DEPLOY_VERIFY:-0}" = "1" ]; then
  warn "post-deploy verification skipped because SKIP_POST_DEPLOY_VERIFY=1"
  exit 0
fi

echo "Verifying Fly machine invariant: exactly one started app machine in ams..."
machines_ok=0
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if flyctl machines list -a agent-passport-hedera --json 2>/dev/null | node -e 'const fs=require("fs"); const m=JSON.parse(fs.readFileSync(0,"utf8")); console.log(m.map(x=>[x.id,x.state,x.region])); if(!(m.length===1&&m[0].state==="started"&&m[0].region==="ams"))process.exit(1)'; then
    machines_ok=1
    break
  fi
  sleep 5
done
[ "$machines_ok" = "1" ] || fail "expected exactly one machine object: started in ams; see docs/DEPLOY/FLY/single-machine-ams.md"

if command -v curl >/dev/null 2>&1; then
  echo "Verifying public /health..."
  ok=0
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if curl -fsSL --max-time 20 https://agent-passport-hedera.fly.dev/health 2>/dev/null | node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(0,"utf8")); console.log(`status=${d.status} db=${d.db} version=${d.version}`); if(d.status!=="healthy"||d.db!=="up")process.exit(1)'; then
      ok=1
      break
    fi
    sleep 5
  done
  [ "$ok" = "1" ] || fail "public /health did not become healthy after deploy"
fi

echo "Deploy verification passed."
