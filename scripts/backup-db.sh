#!/usr/bin/env bash
#
# backup-db.sh — pull a gzipped pg_dump of the prod database to local storage.
#
# The prod PG is the unmanaged fly postgres `agentbadge-pg-vm` (PG 18).
# Local pg_dump is v14 and CANNOT talk to a PG18 server, so the dump runs
# on the pg machine itself (which has pg_dump 18.6) and is fetched via sftp.
#
# Slot logic (per owner policy): backups are deploy-triggered, not cronned —
# at most one backup per slot per day, and only when deploys happen:
#   morning  06:00–13:59   → backup-YYYY-MM-DD-morning.sql.gz
#   noon     14:00–21:59   → backup-YYYY-MM-DD-noon.sql.gz
#   night    22:00–05:59   → backup-YYYY-MM-DD-night.sql.gz
# If the current slot's file already exists, the run is a no-op.
#
# Usage:
#   ./scripts/backup-db.sh [--if-due]   # default: skip if slot already backed up
#   ./scripts/backup-db.sh --force      # always dump (adds -HHMM suffix on collision)
#
# Env overrides:
#   BACKUP_DIR           — target dir (default: <workspace>/docs/BACKUPs)
#   KEEP_BACKUPS         — retention count (default: 30)
#   DATABASE_DEPLOYER_ENV — explicit path to packages/database/.env.deployer

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."
SERVER_ROOT="$PWD"

# Canonical server layout is <workspace>/hackathon/server; worktrees are
# <workspace>/wt-*. Walk upward instead of hardcoding ../../packages/database.
find_deployer_env() {
  local dir="$SERVER_ROOT"
  local i
  for i in 1 2 3 4 5; do
    if [ -f "$dir/packages/database/.env.deployer" ]; then
      printf '%s\n' "$dir/packages/database/.env.deployer"
      return 0
    fi
    dir="$(dirname "$dir")"
  done
  return 1
}

DEPLOYER_ENV="${DATABASE_DEPLOYER_ENV:-}"
if [ -z "$DEPLOYER_ENV" ]; then
  DEPLOYER_ENV="$(find_deployer_env || true)"
fi
[ -n "$DEPLOYER_ENV" ] || { echo "[backup-db] ERROR: packages/database/.env.deployer not found; set DATABASE_DEPLOYER_ENV"; exit 1; }

DB_PACKAGE_DIR="$(cd "$(dirname "$DEPLOYER_ENV")" && pwd)"
WORKSPACE_ROOT="$(cd "$DB_PACKAGE_DIR/../.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$WORKSPACE_ROOT/docs/BACKUPs}"
KEEP_BACKUPS="${KEEP_BACKUPS:-30}"
PG_APP="agentbadge-pg-vm"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

# ── slot calculation ────────────────────────────────────────────────
HOUR=$((10#$(date +%H)))
if   [ "$HOUR" -ge 6 ]  && [ "$HOUR" -lt 14 ]; then SLOT="morning"; SDATE=$(date +%Y-%m-%d)
elif [ "$HOUR" -ge 14 ] && [ "$HOUR" -lt 22 ]; then SLOT="noon";    SDATE=$(date +%Y-%m-%d)
elif [ "$HOUR" -ge 22 ]; then SLOT="night"; SDATE=$(date +%Y-%m-%d)
else SLOT="night"; SDATE=$(date -d "yesterday" +%Y-%m-%d)  # night slot belongs to the evening that started it
fi
STAMP="${SDATE}-${SLOT}"
FILENAME="backup-${STAMP}.sql.gz"

mkdir -p "$BACKUP_DIR"

if [ "$FORCE" = "0" ] && [ -f "$BACKUP_DIR/$FILENAME" ]; then
  echo "[backup-db] slot '$SLOT' already backed up today — skipping (deploy-triggered policy)"
  exit 0
fi
# force-mode collision: add time suffix
if [ -f "$BACKUP_DIR/$FILENAME" ]; then
  FILENAME="backup-${STAMP}-$(date +%H%M).sql.gz"
fi

# ── credentials from .env.deployer (never echoed) ───────────────────
[ -f "$DEPLOYER_ENV" ] || { echo "[backup-db] ERROR: $DEPLOYER_ENV not found"; exit 1; }
CREDS=$(grep -E '^DATABASE_URL="postgres://' "$DEPLOYER_ENV" | head -1 | \
  sed -E 's|^DATABASE_URL="postgres://([^:]+):([^@]+)@[^/]+/([^?"]+).*$|\1 \2 \3|')
read -r DBUSER DBPASS DBNAME <<< "$CREDS"
[ -n "$DBUSER" ] && [ -n "$DBPASS" ] && [ -n "$DBNAME" ] || { echo "[backup-db] ERROR: could not parse DATABASE_URL"; exit 1; }

echo "[backup-db] dumping $DBNAME on $PG_APP (slot: $SLOT)…"

# ── dump on the pg machine (pg_dump 18 lives there) ─────────────────
REMOTE="/tmp/$FILENAME"
timeout 300 fly ssh console -a "$PG_APP" -C "sh -c 'PGPASSWORD=$DBPASS pg_dump -h localhost -p 5432 -U $DBUSER -d $DBNAME --no-owner --no-privileges 2>/tmp/dump.err | gzip > $REMOTE; test ! -s /tmp/dump.err && test \$(stat -c%s $REMOTE 2>/dev/null || echo 0) -gt 1024 || { echo REMOTE-DUMP-FAILED; cat /tmp/dump.err; exit 1; }'" >/dev/null 2>&1 \
  && echo "[backup-db] remote dump ok" \
  || { echo "[backup-db] ERROR: remote pg_dump failed (wireguard? try: fly agent restart)"; exit 1; }

# ── fetch + cleanup remote ──────────────────────────────────────────
timeout 300 fly ssh sftp get "$REMOTE" "$BACKUP_DIR/$FILENAME" -a "$PG_APP" >/dev/null 2>&1 \
  || { echo "[backup-db] ERROR: sftp fetch failed"; exit 1; }
timeout 60 fly ssh console -a "$PG_APP" -C "sh -c 'rm -f $REMOTE'" >/dev/null 2>&1 || true

SIZE=$(stat -c%s "$BACKUP_DIR/$FILENAME" 2>/dev/null || echo 0)
if [ "$SIZE" -lt 10240 ]; then
  echo "[backup-db] ERROR: dump suspiciously small ($SIZE bytes) — keeping file but treating as failure"
  exit 1
fi
echo "[backup-db] saved: $BACKUP_DIR/$FILENAME ($((SIZE/1024/1024))MB)"

# ── retention: keep newest KEEP_BACKUPS files ───────────────────────
cd "$BACKUP_DIR"
ls -1t backup-*.sql.gz 2>/dev/null | tail -n +$((KEEP_BACKUPS+1)) | while read -r old; do
  rm -f "$old" && echo "[backup-db] pruned old backup: $old"
done
