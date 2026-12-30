#!/usr/bin/env bash
# One-shot installer for the local Free OC gateway.
# - copies the bundled gateway to ~/.local/share/free-oc
# - installs/starts a systemd user service on 127.0.0.1:20129
# - backs up and configures ~/.config/opencode/opencode.json
# - verifies the gateway and config end to end
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${FREE_OC_PORT:-20129}"
HOST="${FREE_OC_HOST:-127.0.0.1}"
DEFAULT_MODEL_ID="deepseek-v4.1-flash-free"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
CONFIG_FILE="$CONFIG_ROOT/opencode/opencode.json"
UNIT_DIR="$CONFIG_ROOT/systemd/user"
UNIT_NAME="free-oc-gateway.service"
UNIT_FILE="$UNIT_DIR/$UNIT_NAME"
SERVICE_NAME="free-oc-gateway"
INSTALL_DIR="$HOME/.local/share/free-oc"
STATE_DIR="$HOME/.local/state/free-oc"
STAMP="$(date +%Y%m%d-%H%M%S)"
INSTALL_BACKUP="$HOME/backups/free-oc/install-$STAMP"

log() { printf '\033[1;36m[free-oc]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[free-oc]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[free-oc]\033[0m %s\n' "$*" >&2; exit 1; }

find_bun() {
  local c
  for c in "${BUN_BIN:-}" "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun" "/usr/local/bin/bun" "/opt/bun/bin/bun"; do
    if [ -n "${c:-}" ] && [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

[ -f "$REPO_DIR/gateway/server.ts" ] || die "gateway/server.ts not found; run this script from the repository root"

log "Checking Bun..."
BUN_BIN="$(find_bun || true)"
if [ -z "$BUN_BIN" ]; then
  log "Bun not found; installing Bun first..."
  curl -fsSL https://bun.sh/install | bash
  BUN_BIN="$HOME/.bun/bin/bun"
  [ -x "$BUN_BIN" ] || die "Bun installation failed"
fi
BUN_VERSION="$("$BUN_BIN" --version)"
log "Bun: $BUN_BIN ($BUN_VERSION)"

if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -qE "[:.]${PORT}[[:space:]]"; then
  EXISTING_HEALTH="$(curl -fsS -m 2 "http://$HOST:$PORT/health" 2>/dev/null || true)"
  if ! grep -q '"provider":"free-oc-gateway"' <<<"$EXISTING_HEALTH"; then
    die "Port $PORT is already used by another service. Free it or run with FREE_OC_PORT=20130 bash install.sh."
  fi
  log "Port $PORT already serves Free OC; it will be restarted via systemd."
fi

log "Installing gateway files to $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR" "$INSTALL_BACKUP"
rm -rf "$INSTALL_DIR/gateway"
cp -R "$REPO_DIR/gateway" "$INSTALL_DIR/gateway"
rm -rf "$INSTALL_DIR/scripts"
cp -R "$REPO_DIR/scripts" "$INSTALL_DIR/scripts"
if [ -d "$INSTALL_DIR/gateway/__pycache__" ]; then rm -rf "$INSTALL_DIR/gateway/__pycache__"; fi
GATEWAY_ENTRY="$INSTALL_DIR/gateway/server.ts"
[ -f "$GATEWAY_ENTRY" ] || die "Gateway copy failed: $GATEWAY_ENTRY missing"

# Back up the current OpenCode config before modifying it.
if [ -f "$CONFIG_FILE" ]; then
  mkdir -p "$INSTALL_BACKUP"
  cp -p "$CONFIG_FILE" "$INSTALL_BACKUP/opencode.json"
  log "Backed up OpenCode config: $INSTALL_BACKUP/opencode.json"
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$UNIT_DIR"
  sed \
    -e "s|@HOME@|$HOME|g" \
    -e "s|@BUN@|$BUN_BIN|g" \
    -e "s|@GATEWAY@|$GATEWAY_ENTRY|g" \
    -e "s|@HOST@|$HOST|g" \
    -e "s|@PORT@|$PORT|g" \
    "$REPO_DIR/systemd/free-oc-gateway.service.in" > "$UNIT_FILE"
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT_NAME" >/dev/null
  systemctl --user restart "$UNIT_NAME"
  log "systemd user service enabled: $SERVICE_NAME ($UNIT_FILE)"
else
  warn "systemd user manager not available; starting gateway with nohup instead"
  mkdir -p "$STATE_DIR"
  if [ -f "$STATE_DIR/gateway.pid" ]; then
    OLD_PID="$(cat "$STATE_DIR/gateway.pid" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then kill "$OLD_PID" 2>/dev/null || true; sleep 1; fi
  fi
  nohup env FREE_OC_HOST="$HOST" FREE_OC_PORT="$PORT" "$BUN_BIN" "$GATEWAY_ENTRY" >> "$STATE_DIR/gateway.log" 2>&1 &
  echo $! > "$STATE_DIR/gateway.pid"
  log "Gateway started (PID $(cat "$STATE_DIR/gateway.pid")); log: $STATE_DIR/gateway.log"
fi

log "Waiting for gateway health at http://$HOST:$PORT/health ..."
READY=0
for _ in $(seq 1 30); do
  HEALTH="$(curl -fsS -m 2 "http://$HOST:$PORT/health" 2>/dev/null || true)"
  if grep -q '"provider":"free-oc-gateway"' <<<"$HEALTH" && grep -q '"status":"ok"' <<<"$HEALTH"; then
    READY=1
    break
  fi
  sleep 1
done
if [ "$READY" != "1" ]; then
  warn "Health check failed. Recent service log:"
  if command -v journalctl >/dev/null 2>&1; then journalctl --user -u "$SERVICE_NAME" -n 30 --no-pager 2>/dev/null || true; fi
  die "Gateway did not become healthy on port $PORT"
fi
if ! grep -q '"runtime":"bun/' <<<"$HEALTH"; then
  die "Gateway is not running under Bun: $HEALTH"
fi
log "Gateway healthy: $(grep -o '"runtime":"[^"]*"' <<<"$HEALTH" | head -1)"

log "Configuring OpenCode..."
FREE_OC_HOST="$HOST" FREE_OC_PORT="$PORT" \
  "$BUN_BIN" "$INSTALL_DIR/scripts/configure-opencode.mjs" "$CONFIG_FILE"

log "Running end-to-end verification..."
FREE_OC_HOST="$HOST" FREE_OC_PORT="$PORT" \
  FREE_OC_MODEL_ID="$DEFAULT_MODEL_ID" \
  "$BUN_BIN" "$INSTALL_DIR/scripts/verify.mjs"

cat <<EOF

Done. OpenCode is configured to use:
  provider : free-oc (Free OC) -> http://$HOST:$PORT/v1 (apiKey: public)
  model    : free-oc/$DEFAULT_MODEL_ID#max  (max reasoning effort by default)
  models   : active free models with full metadata; auto-synced from discovery
  official OpenCode provider/models left untouched and enabled
  user config (MCP servers, agents, providers, model choice) preserved
  usage    : exact persistent per-model token accounting + charts on the status page
  rotation : fresh session per request/retry + IPv4/IPv6 egress lane round-robin
  quota    : persistent cooldown ledger + fail-fast circuit breaker (honest Retry-After)
  adapters : /v1/chat/completions, /v1/responses, /v1/messages, /v1/messages/count_tokens
  state    : ~/.local/state/free-oc/{usage,quota,fingerprint}.json (auto-captured)

Close and reopen OpenCode (or start a new session), then send a message.
Service status: systemctl --user status $SERVICE_NAME
Status page:    http://$HOST:$PORT/  (models, gate, token usage charts)
Health:         curl -s http://$HOST:$PORT/health
Usage JSON:     curl -s http://$HOST:$PORT/usage
Quota JSON:     curl -s http://$HOST:$PORT/quota
Verify:         $BUN_BIN $INSTALL_DIR/scripts/verify.mjs
Self-test:      $BUN_BIN $INSTALL_DIR/scripts/selftest.mjs
Doctor:         bash $INSTALL_DIR/scripts/doctor.sh
Recover/reset:  bash $INSTALL_DIR/scripts/recover.sh
EOF
