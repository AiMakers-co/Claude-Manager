#!/usr/bin/env bash
#
# Prune stale Baileys pre-keys from the bridge auth dir.
#
# The auth dir grows without bound: every reconnect uploads a fresh batch of
# one-time pre-keys and the consumed ones are never cleaned up (4k+ files, 2.3k
# of them pre-key-*.json, as of 2026-07-29). Thousands of tiny files slow every
# useMultiFileAuthState() read at startup.
#
# ONLY `pre-key-*.json` files are touched, and only ones that are BOTH older
# than 14 days AND outside the 100 newest. Everything else — creds.json,
# session-*, lid-mapping-*, sender-key-*, sender-key-memory-*, tctoken-*,
# device-list-*, app-state-* — is load-bearing and never deleted.
#
# RUN THIS WITH THE BRIDGE STOPPED. A live bridge writes into this dir.
#
# Usage:  bash scripts/prune-auth.sh [--dry-run]

set -euo pipefail

AUTH_DIR="${WA_BRIDGE_AUTH_DIR:-$HOME/Library/Application Support/co.aimakers.whatsapp-bridge/bridge/auth}"
PARENT_DIR="$(dirname "$AUTH_DIR")"
AUTH_NAME="$(basename "$AUTH_DIR")"
KEEP_NEWEST=100
MAX_AGE_DAYS=14
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

[ -d "$AUTH_DIR" ] || { echo "auth dir not found: $AUTH_DIR" >&2; exit 1; }
[ -f "$AUTH_DIR/creds.json" ] || { echo "refusing to prune: no creds.json in $AUTH_DIR" >&2; exit 1; }

before_total=$(find "$AUTH_DIR" -type f | wc -l | tr -d ' ')
before_prekeys=$(find "$AUTH_DIR" -maxdepth 1 -type f -name 'pre-key-*.json' | wc -l | tr -d ' ')
echo "auth dir : $AUTH_DIR"
echo "before   : $before_total files total, $before_prekeys pre-key files"

# ── 1. Back up the WHOLE auth dir and verify the tarball has creds.json ──
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$PARENT_DIR/auth-backup-$STAMP.tar.gz"
echo "backup   : $BACKUP"
tar -czf "$BACKUP" -C "$PARENT_DIR" "$AUTH_NAME"
if ! tar -tzf "$BACKUP" | grep -q "^$AUTH_NAME/creds.json$"; then
  echo "BACKUP VERIFICATION FAILED — creds.json not found inside $BACKUP; nothing deleted." >&2
  exit 1
fi
echo "backup   : verified (creds.json present)"

# ── 2. Delete only stale pre-keys, always keeping the 100 newest ──
# Newest-first listing by mtime; everything past the keep window is a candidate,
# and of those only the ones older than MAX_AGE_DAYS actually go.
protected_list="$(mktemp)"
candidates="$(mktemp)"
trap 'rm -f "$protected_list" "$candidates"' EXIT

# NOTE: awk, not `head`. Under `set -o pipefail` a `head` that closes the pipe
# early SIGPIPEs `sort` (exit 141) and `set -e` aborts the whole script — after
# the backup, before any deletion. It only triggers past the pipe buffer
# (~64KB, i.e. a few hundred real paths), so it passes on a small test dir and
# fails on the real 2.3k-file one. awk reads the stream to the end.
find "$AUTH_DIR" -maxdepth 1 -type f -name 'pre-key-*.json' -print0 \
  | xargs -0 stat -f '%m %N' 2>/dev/null \
  | sort -rn \
  | awk -v n="$KEEP_NEWEST" 'NR<=n' \
  | cut -d' ' -f2- > "$protected_list"

deleted=0
while IFS= read -r -d '' f; do
  grep -Fxq "$f" "$protected_list" && continue   # one of the 100 newest
  if [ "$DRY_RUN" = "1" ]; then
    deleted=$((deleted + 1))
  else
    rm -f "$f" && deleted=$((deleted + 1))
  fi
done < <(find "$AUTH_DIR" -maxdepth 1 -type f -name 'pre-key-*.json' -mtime "+$MAX_AGE_DAYS" -print0)

# ── 3. Report ──
after_total=$(find "$AUTH_DIR" -type f | wc -l | tr -d ' ')
after_prekeys=$(find "$AUTH_DIR" -maxdepth 1 -type f -name 'pre-key-*.json' | wc -l | tr -d ' ')
echo "deleted  : $deleted stale pre-key files$([ "$DRY_RUN" = "1" ] && echo ' (DRY RUN — nothing removed)')"
echo "after    : $after_total files total, $after_prekeys pre-key files"
echo "restore  : tar -xzf '$BACKUP' -C '$PARENT_DIR'"

# ── 4. Retention: keep only the 3 newest backups ──
# Every tarball contains creds.json — a live WhatsApp identity. They must not
# pile up indefinitely next to the auth dir. Only runs after a successful
# prune, so a failed run never destroys history.
# A dry run must mutate NOTHING — it only reports what a real run would remove.
pruned_backups=0
while IFS= read -r old; do
  [ -n "$old" ] || continue
  if [ "$DRY_RUN" = "1" ]; then
    pruned_backups=$((pruned_backups + 1))
  else
    rm -f "$old" && pruned_backups=$((pruned_backups + 1))
  fi
done < <(ls -1t "$PARENT_DIR"/auth-backup-*.tar.gz 2>/dev/null | awk 'NR>3')
if [ "$pruned_backups" -gt 0 ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "backups  : would remove $pruned_backups older tarball(s), keeping the 3 newest (DRY RUN)"
  else
    echo "backups  : removed $pruned_backups older tarball(s), keeping the 3 newest"
  fi
fi
exit 0
