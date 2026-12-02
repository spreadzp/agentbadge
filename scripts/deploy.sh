#!/usr/bin/env bash
#
# Deploy to Fly.io with build-args (APP_VERSION, GIT_COMMIT, BUILD_DATE).
#
# Usage:
#   ./scripts/deploy.sh          # deploy with auto-detected values
#   bun run deploy               # same via package.json
#
# Auto-detects:
#   APP_VERSION  — from package.json "version" field
#   GIT_COMMIT   — from git rev-parse --short HEAD
#   BUILD_DATE   — current UTC date (YYYY-MM-DD)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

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
GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD)}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%d)}"

echo "Deploying with:"
echo "  APP_VERSION=${APP_VERSION}"
echo "  GIT_COMMIT=${GIT_COMMIT}"
echo "  BUILD_DATE=${BUILD_DATE}"
echo ""

# ── Pre-deploy DB backup (deploy-triggered, slot-deduped) ──────────
# Policy: max one backup per slot (morning/noon/night) per day, only on
# days with deploys. Runs BEFORE migrations touch anything. Non-blocking:
# a wireguard blip must not cancel a deploy, but the warning is loud.
if [ -x "scripts/backup-db.sh" ]; then
  scripts/backup-db.sh --if-due || echo "⚠️  [deploy] DB backup FAILED — deploy continues, but prod has no fresh restore point"
fi

# ── Sync prisma migration assets → tracked deploy/database/ ─────────
# Migrations run on the fly release machine from /app/deploy/database
# (see fly.toml release_command). The dir is COMMITTED — CI checkouts must
# carry it too, so commit the diff after syncing schema/migration changes.
DEPLOY_DB="deploy/database"
if [ -d "../../packages/database" ]; then
  mkdir -p "$DEPLOY_DB/src"
  # prisma db migrate needs the full emit output (contract.prisma + emitted
  # contract.json/contract.d.ts/db.ts) — sync the whole dir, file-by-file
  # copies kept hitting missing-artifact errors on the release machine.
  rsync -a --delete "../../packages/database/src/prisma/" "$DEPLOY_DB/src/prisma/"
  # Migration graph lives in migrations/: app/<name>/ edges + refs/db.json
  # pointers + snapshots/<hash>/ contract snapshots. Without it prisma sees
  # an empty graph and fails with MIGRATION.MARKER_MISMATCH.
  rsync -a --delete "../../packages/database/migrations/" "$DEPLOY_DB/migrations/"
  rsync -a "../../packages/database/package.json" "$DEPLOY_DB/"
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

exec fly deploy \
  --build-arg "APP_VERSION=${APP_VERSION}" \
  --build-arg "GIT_COMMIT=${GIT_COMMIT}" \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  "$@"
