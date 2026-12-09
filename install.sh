#!/usr/bin/env bash
# Install OpenWhispr Webhook into ~/.openwhispr/webhook and run it every minute with launchd.
#   ./install.sh              install or update (keeps your .env and state)
#   ./install.sh --uninstall  stop and remove the background job (keeps ~/.openwhispr/webhook)
set -euo pipefail

LABEL="local.openwhispr-webhook"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${OPENWHISPR_WEBHOOK_HOME:-$HOME/.openwhispr/webhook}"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
LOG="$HOME/Library/Logs/openwhispr-webhook.log"
DOMAIN="gui/$(id -u)"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Background job removed. Settings and state are still in $DEST (delete that folder to remove everything)."
  exit 0
fi

# Prefer Homebrew's node: a stable path, and the binary to give Full Disk Access to.
NODE=""
for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null || true)"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then NODE="$candidate"; break; fi
done
if [[ -z "$NODE" ]]; then echo "Node.js 20.12 or newer is required: brew install node"; exit 1; fi
if ! "$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=12)?0:1)'; then
  echo "Node.js 20.12 or newer is required (found $("$NODE" --version) at $NODE)"; exit 1
fi

mkdir -p "$DEST"
cp "$SRC/openwhispr-webhook.mjs" "$SRC/package.json" "$SRC/package-lock.json" "$SRC/.env.example" "$DEST/"
(cd "$DEST" && PATH="$(dirname "$NODE"):$PATH" npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error)

if [[ ! -f "$DEST/.env" ]]; then
  sed "s/^NOT_BEFORE=.*/NOT_BEFORE=$(date +%F)/" "$SRC/.env.example" > "$DEST/.env"
  chmod 600 "$DEST/.env"
  echo "Created $DEST/.env"
fi

mkdir -p "$AGENTS" "$(dirname "$LOG")"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DEST/openwhispr-webhook.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$DEST</string>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$LOG</string>
  <key>StandardErrorPath</key>
  <string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
if grep -Eq '^WEBHOOK_URL=[^[:space:]]+' "$DEST/.env"; then
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "Installed. Checks for finished notes every minute. Log: $LOG"
else
  echo "Installed, not started yet: set WEBHOOK_URL in $DEST/.env, then run ./install.sh again."
fi
echo "Self-test:            \"$NODE\" \"$DEST/openwhispr-webhook.mjs\" --check"
echo "Phone calls (optional): give Full Disk Access to $("$NODE" -p 'require("fs").realpathSync(process.execPath)')"
