#!/bin/bash
#
# AI Ops — installer / TCC-elimination packager.
#
# Moves the app out of ~/Documents (TCC-protected → macOS nags on every launch)
# and gives it a STABLE code identity so consent sticks:
#
#   • App bundle   → /Applications/AI Ops.app        (signed, stable identity)
#   • Runtime      → ~/Library/Application Support/AI Ops/
#                     server.mjs, dashboard.html, docs/  (+ .cache/, server.log
#                     created there at runtime — all under ~/Library, TCC-free)
#   • WA sidecar   → ~/Library/Application Support/AI Ops/bin/wa-bridge-daemon
#                     (compiled from bridge/ with bun; respawned by the server
#                     on the restart step below)
#
# The app resolves its runtime dir at launch (main.swift Config.serverDir):
#   $AIOPS_SERVER_DIR → ~/Library/Application Support/AI Ops → legacy walk.
#
# Idempotent: safe to re-run. Re-run after any code change to redeploy.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILT_APP="$SRC_DIR/AI Ops.app"
APP_DEST="/Applications/AI Ops.app"
APPSUP="$HOME/Library/Application Support/AI Ops"
# Codesigning identity — SET THIS TO YOUR OWN. List the identities available on
# this Mac with:  security find-identity -v -p codesigning
# Then export SIGN_ID, or edit the placeholder below, e.g.
#   SIGN_ID="Apple Development: Your Name (ABCDE12345)"
# Left as the placeholder, step (b) falls back to ad-hoc signing: fine for a
# local build, but the code identity churns and macOS TCC consent won't stick.
SIGN_ID="${SIGN_ID:-Apple Development: Your Name (XXXXXXXXXX)}"
PORT=8934

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m!!  %s\033[0m\n' "$1"; }
die()  { printf '\033[1;31mXX  %s\033[0m\n' "$1" >&2; exit 1; }

# ── (a) Build ────────────────────────────────────────────────────────────────
step "Building app bundle (menubar/build.sh)"
"$SRC_DIR/menubar/build.sh"
[ -d "$BUILT_APP" ] || die "build.sh did not produce '$BUILT_APP'"

# ── (b) Sign with the stable Developer identity ──────────────────────────────
step "Codesigning with stable identity"
if codesign --force --deep --sign "$SIGN_ID" "$BUILT_APP" 2>/tmp/aiops-codesign.err; then
  IDENT="$(codesign -dvv "$BUILT_APP" 2>&1 | grep -i '^Authority=' | head -1 || true)"
  echo "    signed: ${IDENT:-$SIGN_ID}"
else
  warn "########################################################################"
  warn "# Developer identity '$SIGN_ID'"
  warn "# was NOT usable ($(tr '\n' ' ' </tmp/aiops-codesign.err))."
  warn "# FALLING BACK TO AD-HOC SIGNING — the code identity will CHURN on every"
  warn "# rebuild and macOS TCC consent will NOT stick. Fix the signing identity."
  warn "########################################################################"
  codesign --force --deep --sign - "$BUILT_APP" || die "ad-hoc codesign failed"
fi

# ── (c) Sync runtime to Application Support (TCC-free) ───────────────────────
step "Syncing runtime → $APPSUP"
mkdir -p "$APPSUP"
# Only the runtime ships. .cache/ + server.log are created in-place at runtime
# and must survive redeploys, so they are NOT part of this transfer.
rsync -a \
  --exclude '.git' --exclude 'menubar' --exclude 'server.log' --exclude '.cache' \
  "$SRC_DIR/server.mjs" "$SRC_DIR/dashboard.html" "$SRC_DIR/docs" \
  "$APPSUP/"
[ -f "$APPSUP/server.mjs" ]     || die "server.mjs missing in $APPSUP"
[ -f "$APPSUP/dashboard.html" ] || die "dashboard.html missing in $APPSUP"
echo "    runtime: $(cd "$APPSUP" && ls -d server.mjs dashboard.html docs 2>/dev/null | tr '\n' ' ')"

# ── (d) Install app to /Applications atomically ──────────────────────────────
step "Installing → $APP_DEST"
[ -w /Applications ] || die "/Applications not writable — run as an admin user"
STAGE="/Applications/.AI Ops.app.stage.$$"
OLD="/Applications/.AI Ops.app.old.$$"
rm -rf "$STAGE" "$OLD"
ditto "$BUILT_APP" "$STAGE"                 # preserves signature
if [ -d "$APP_DEST" ]; then mv "$APP_DEST" "$OLD"; fi
mv "$STAGE" "$APP_DEST"                      # atomic rename on same volume
rm -rf "$OLD"
codesign --verify --deep --strict "$APP_DEST" 2>/dev/null \
  && echo "    signature verified at destination" \
  || warn "codesign --verify reported issues at destination (ad-hoc build?)"

# ── (e) Bridge sidecar — build from in-repo bridge/ and deploy ───────────────
# The supervised server spawns $APPSUP/bin/wa-bridge-daemon as a child; the
# restart step below picks up the fresh binary, so replacing it here suffices.
step "Building WhatsApp bridge sidecar (bridge/)"
BRIDGE_DIR="$SRC_DIR/bridge"
BRIDGE_BIN="$BRIDGE_DIR/bin/wa-bridge-daemon"
DAEMON_DEST="$APPSUP/bin/wa-bridge-daemon"
[ -d "$BRIDGE_DIR" ] || die "bridge/ source missing at $BRIDGE_DIR"
command -v bun >/dev/null 2>&1 || die "bun not found on PATH — needed to compile the sidecar"
if [ ! -d "$BRIDGE_DIR/node_modules" ] || [ "$BRIDGE_DIR/package.json" -nt "$BRIDGE_DIR/node_modules" ]; then
  echo "    deps: bun install"
  (cd "$BRIDGE_DIR" && bun install --no-save) || die "bun install failed in bridge/"
else
  echo "    deps: node_modules up to date, skipping bun install"
fi
(cd "$BRIDGE_DIR" && bun run build:sidecar) || die "sidecar build failed (bun run build:sidecar in bridge/)"
[ -x "$BRIDGE_BIN" ] || die "sidecar build produced no executable at $BRIDGE_BIN"
mkdir -p "$APPSUP/bin"
if [ -f "$DAEMON_DEST" ]; then
  BAK="$DAEMON_DEST.bak-install-$(date +%Y%m%d-%H%M)"
  cp -p "$DAEMON_DEST" "$BAK"
  echo "    backup: $(basename "$BAK")"
fi
# Stage + atomic rename so the running daemon's inode is never written in place.
cp "$BRIDGE_BIN" "$DAEMON_DEST.stage.$$"
chmod 755 "$DAEMON_DEST.stage.$$"
mv -f "$DAEMON_DEST.stage.$$" "$DAEMON_DEST"
echo "    sidecar: $(du -h "$DAEMON_DEST" | cut -f1 | tr -d ' ') → $DAEMON_DEST"

# ── (f) Restart ──────────────────────────────────────────────────────────────
step "Restarting"
pkill -x "AI Ops" 2>/dev/null || true
# Kill any orphaned node server LISTENING on the port. `-sTCP:LISTEN` is critical:
# a bare `lsof -ti :$PORT` also matches ESTABLISHED *client* sockets (a browser tab
# with the dashboard's long-lived SSE stream open, a polling curl/agent) and would
# SIGTERM those too. We only want the server that owns the listening socket.
PIDS="$(lsof -ti tcp:$PORT -sTCP:LISTEN 2>/dev/null || true)"
[ -n "$PIDS" ] && kill $PIDS 2>/dev/null || true
# Wait for the listener to actually release the port before relaunching. Otherwise
# the freshly-opened app's ensureRunning ping can hit the still-draining old server,
# succeed, and skip its own spawn — then the old server exits and the app is left
# with no backend. Poll up to ~5s for the LISTEN socket to disappear.
for _ in $(seq 1 20); do
  lsof -ti tcp:$PORT -sTCP:LISTEN >/dev/null 2>&1 || break
  sleep 0.25
done
open "$APP_DEST"

# ── (g) Verify ───────────────────────────────────────────────────────────────
step "Verifying (≤10s)"
APP_OK=""; SRV_OK=""
for _ in $(seq 1 20); do
  [ -z "$APP_OK" ] && pgrep -f "/Applications/AI Ops.app/Contents/MacOS/AI Ops" >/dev/null && APP_OK=1
  if [ -z "$SRV_OK" ]; then
    CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/accounts" 2>/dev/null || true)"
    [ "$CODE" = "200" ] && SRV_OK=1
  fi
  [ -n "$APP_OK" ] && [ -n "$SRV_OK" ] && break
  sleep 0.5
done
[ -n "$APP_OK" ] && echo "    app: RUNNING from /Applications"        || die "app did not start from /Applications"
[ -n "$SRV_OK" ] && echo "    server: 200 on /api/accounts (:$PORT)"  || die "server did not return 200 on /api/accounts within 10s"

step "Done — AI Ops installed, signed, TCC-free."
