#!/usr/bin/env bash
# Install or update OpenWhispr Webhook. Safe to run again: your settings and state are kept.
#   ./install.sh                  guided install: asks for what's missing
#   ./install.sh <settings-file>  same, with the webhook settings a colleague gave you
#   ./install.sh --uninstall      stop and remove the background job
#
# Everything goes into ~/.openwhispr/webhook. launchd starts it when a recording starts or
# stops (with the meeting-events profile in profile/), otherwise every 5 minutes.
set -euo pipefail

LABEL="local.openwhispr-webhook"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${OPENWHISPR_WEBHOOK_HOME:-$HOME/.openwhispr/webhook}"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
LOG="$HOME/Library/Logs/openwhispr-webhook.log"
DOMAIN="gui/$(id -u)"
OW_DATA="${OPENWHISPR_DATA_DIR:-$HOME/Library/Application Support/open-whispr}"
MANAGED_PREFS="${OPENWHISPR_MANAGED_PREFS:-/Library/Managed Preferences/com.gizmolabs.openwhispr.plist}"
HELPER="$DEST/call-lookup/OpenWhispr Call Lookup.app"
INTERACTIVE=""; if [[ -t 0 && -t 1 ]]; then INTERACTIVE=1; fi

say() { printf '%s\n' "$*"; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
stop() { say "$*" >&2; exit 1; }
ask() { local answer=""; read -r -p "$1" answer && say "$answer"; }
yes_to() { local answer=""; read -r -p "$1 [Y/n] " answer || true; [[ ! "$answer" =~ ^[Nn] ]]; }
# Waits until a command succeeds, for at most 5 minutes; Enter skips.
wait_for() { local i; for ((i = 0; i < 150; i++)); do if "$@"; then return 0; fi; if read -r -t 2; then return 1; fi; done; return 1; }

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  tccutil reset SystemPolicyAllFiles local.openwhispr-webhook.call-lookup >/dev/null 2>&1 || true
  rm -rf "$DEST/call-lookup" "$DEST/.call-lookup.sha256"
  say "Background job and call lookup helper removed."
  say "Still there: your settings in $DEST (delete that folder to remove everything), and the"
  say "meeting-events profile, if you installed it (System Settings > General > Device Management)."
  exit 0
fi
TEAM_SETTINGS="${1:-}"
if [[ -n "$TEAM_SETTINGS" && ! -f "$TEAM_SETTINGS" ]]; then stop "Settings file not found: $TEAM_SETTINGS"; fi

# ── What has to be there already ──
[[ "$(uname)" == "Darwin" ]] || stop "This only runs on macOS."
[[ -f "$OW_DATA/transcriptions.db" ]] || stop "OpenWhispr isn't set up yet. Install it, open it once, then run this again. (Looked in $OW_DATA)"
NODE="" # prefer Homebrew's node: a path that survives updates
for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null || true)"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then NODE="$candidate"; break; fi
done
[[ -n "$NODE" ]] || stop "Node.js is missing. Install it with: brew install node"
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=12)?0:1)' ||
  stop "Node.js 20.12 or newer is needed, found $("$NODE" --version) at $NODE. Update it with: brew upgrade node"

# ── Program files ──
step "Installing into $DEST"
mkdir -p "$DEST"
cp "$SRC/openwhispr-webhook.mjs" "$SRC/package.json" "$SRC/package-lock.json" "$SRC/.env.example" "$DEST/"
(cd "$DEST" && PATH="$(dirname "$NODE"):$PATH" npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error >/dev/null)

# The helper that looks up phone calls. macOS ties its permission to this exact build, so only
# rebuild it when its source changed.
HELPER_SUM="$(cat "$SRC/call-lookup/call-lookup.c" "$SRC/call-lookup/Info.plist" | shasum -a 256 | cut -d' ' -f1)"
if [[ ! -d "$HELPER" || "$(cat "$DEST/.call-lookup.sha256" 2>/dev/null || true)" != "$HELPER_SUM" ]]; then
  if xcode-select -p >/dev/null 2>&1; then
    rm -rf "$HELPER"
    mkdir -p "$HELPER/Contents/MacOS"
    cp "$SRC/call-lookup/Info.plist" "$HELPER/Contents/Info.plist"
    clang -O2 -Wall -o "$HELPER/Contents/MacOS/call-lookup" "$SRC/call-lookup/call-lookup.c" -lsqlite3
    codesign --force --sign - "$HELPER" 2>/dev/null
    say "$HELPER_SUM" > "$DEST/.call-lookup.sha256"
  else
    say "Phone calls are skipped: that needs Apple's command line tools. Run xcode-select --install, then this again."
  fi
fi
say "Done."

# ── Settings (.env) ──
get_env() { KEY="$1" FILE="$DEST/.env" "$NODE" -p 'require("util").parseEnv(require("fs").readFileSync(process.env.FILE,"utf8"))[process.env.KEY]??""'; }
set_env() { # key, value as it should appear in the file
  KEY="$1" VALUE="$2" FILE="$DEST/.env" "$NODE" -e '
    const fs = require("fs"), { KEY, VALUE, FILE } = process.env, line = `${KEY}=${VALUE}`, re = new RegExp(`^${KEY}=.*$`, "m");
    const s = fs.readFileSync(FILE, "utf8");
    fs.writeFileSync(FILE, re.test(s) ? s.replace(re, () => line) : `${s.trimEnd()}\n${line}\n`);'
}
if [[ ! -f "$DEST/.env" ]]; then (umask 077 && cp "$SRC/.env.example" "$DEST/.env"); fi
chmod 600 "$DEST/.env"

if [[ -n "$TEAM_SETTINGS" ]]; then
  if [[ -n "$(get_env WEBHOOK_URL)" ]]; then
    say "You already have webhook settings, so $TEAM_SETTINGS is not used. To switch, clear WEBHOOK_URL in $DEST/.env and run this again."
  else
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^([A-Z_]+)=(.+)$ ]]; then set_env "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"; fi
    done < "$TEAM_SETTINGS"
    [[ -n "$(get_env WEBHOOK_URL)" ]] || stop "$TEAM_SETTINGS has no WEBHOOK_URL."
    say "Webhook settings copied from $TEAM_SETTINGS. It contains a secret, so delete it when you're done."
  fi
fi

if [[ -n "$INTERACTIVE" && -z "$(get_env WEBHOOK_URL)" ]]; then
  step "Where should finished notes go?"
  while :; do
    URL="$(ask "Webhook URL: ")"
    if [[ "$URL" =~ ^https?://[^[:space:]]+$ ]]; then break; fi
    say "That should start with https://"
  done
  if [[ "$URL" == */webhook-test/* ]]; then say "Note: this is an n8n test URL, which only works while you're testing. Use the production URL for daily use."; fi
  HEADER="$(ask "Name of the header with the secret (Enter for Authorization, or - for none): ")"
  if [[ "$HEADER" != "-" ]]; then
    read -r -s -p "Secret (stays hidden): " SECRET || true; echo
    # JSON in single quotes; \u0027 keeps a quote inside the secret from ending it early.
    set_env WEBHOOK_HEADERS "$(H="${HEADER:-Authorization}" S="$SECRET" "$NODE" -p 'const {H,S}=process.env; "\u0027"+JSON.stringify({[H]:H.toLowerCase()==="authorization"&&!/\s/.test(S)?`Bearer ${S}`:S}).replace(/\u0027/g,"\\u0027")+"\u0027"')"
  fi
  set_env WEBHOOK_URL "$URL"
fi
if [[ -n "$INTERACTIVE" && -z "$(get_env RECORDED_BY)" ]]; then
  ME="$(ask "Your name or work email, so the webhook knows whose note it is (Enter to skip): ")"
  if [[ -n "$ME" ]]; then set_env RECORDED_BY "\"${ME//\"/}\""; fi
fi

# ── Meeting events: OpenWhispr tells us when a recording stops ──
audit_path() { /usr/bin/plutil -extract AuditLogPath raw "$MANAGED_PREFS" 2>/dev/null; }
has_profile() { [[ -n "$(audit_path || true)" ]]; }
openwhispr_pid() { pgrep -x OpenWhispr | head -1 || true; }
if ! has_profile && [[ -n "$INTERACTIVE" ]]; then
  step "Send notes right after each meeting (recommended)"
  say "This installs a small profile that makes OpenWhispr log when a recording starts and stops."
  say "Without it, notes are sent 10 to 15 minutes after a meeting."
  if yes_to "Install it?"; then
    OLD_PID="$(openwhispr_pid)"
    open "$SRC/profile/openwhispr-meeting-events.mobileconfig" || true
    sleep 2
    open "x-apple.systempreferences:com.apple.Profiles-Settings.extension" || true
    say "  1. In the System Settings window (General > Device Management), double-click"
    say "     \"OpenWhispr Webhook: meeting events\", click Install and enter your Mac password."
    say "  Waiting for the profile. Press Enter to skip."
    if wait_for has_profile; then
      say "  Profile installed."
      if [[ -n "$OLD_PID" ]]; then
        say "  2. Quit OpenWhispr completely (Cmd+Q, not during a recording) and open it again."
        say "  Waiting for the restart. Press Enter to skip."
        restarted() { local pid; pid="$(openwhispr_pid)"; [[ -n "$pid" && "$pid" != "$OLD_PID" ]]; }
        if wait_for restarted; then say "  OpenWhispr restarted."; else say "  Skipped. Restart OpenWhispr yourself before your next meeting."; fi
      fi
    else
      say "  Skipped. Run ./install.sh again whenever you want it."
    fi
  fi
fi

# ── Background job ──
if has_profile; then
  AUDIT_PATH="$(audit_path)"
  mkdir -p "$AUDIT_PATH" "$OW_DATA/audit"
  TRIGGER="  <key>WatchPaths</key>
  <array>
    <string>$AUDIT_PATH</string>
    <string>$OW_DATA/audit</string>
  </array>"
  TRIGGER_TEXT="Sends each meeting as soon as OpenWhispr has finished it; nothing runs in between."
else
  TRIGGER="  <key>StartInterval</key>
  <integer>300</integer>"
  TRIGGER_TEXT="Checks every 5 minutes."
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
  <key>EnvironmentVariables</key>
  <dict>
    <key>OPENWHISPR_DATA_DIR</key>
    <string>$OW_DATA</string>
  </dict>
$TRIGGER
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

step "Background job"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
if [[ -z "$(get_env WEBHOOK_URL)" ]]; then
  say "Not started: there's no WEBHOOK_URL yet. Set it in $DEST/.env, then run this again."
  exit 0
fi
launchctl bootstrap "$DOMAIN" "$PLIST"
say "Started. $TRIGGER_TEXT"

# ── Phone calls ──
# macOS only lets a person (or a company's device management) grant Full Disk Access. So open
# the right screen, show the helper in Finder, and wait for the switch.
calls() { "$NODE" "$DEST/openwhispr-webhook.mjs" --check-calls 2>/dev/null; }
calls_ok() { calls >/dev/null; }
if [[ -d "$HELPER" ]]; then
  if RESULT="$(calls)"; then CALLS=1; else CALLS=""; fi
  if [[ "$RESULT" != "off" ]]; then
    step "Phone calls"
    if [[ -z "$CALLS" && -n "$INTERACTIVE" ]] && ! yes_to "Add the phone number to notes of phone calls? This needs one switch in System Settings."; then
      set_env CALL_LOG off
      say "Phone calls are off. To change that, set CALL_LOG=on in $DEST/.env and run this again."
    else
      if [[ -z "$CALLS" ]]; then
        say "  In System Settings > Privacy & Security > Full Disk Access, switch on \"OpenWhispr Call Lookup\"."
        say "  Not in the list? Drag it there from the Finder window."
        open "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles" || true
        open -R "$HELPER" || true
        if [[ -n "$INTERACTIVE" ]]; then
          say "  Waiting for the switch. Press Enter to skip."
          if wait_for calls_ok; then CALLS=1; else say "  Skipped. Run ./install.sh again to finish this."; fi
        fi
      fi
      if [[ -n "$CALLS" ]]; then say "On: notes of phone calls get the number."; fi
      CLI="${OPENWHISPR_CLI:-$DEST/node_modules/@openwhispr/cli/dist/index.js}"
      FOLDERS="$("$NODE" "$CLI" --local folders list --format json 2>/dev/null || true)"
      if [[ -n "$CALLS" && -n "$INTERACTIVE" && "$FOLDERS" == *'"name"'* ]] && ! grep -qi '"name": *"phone calls"' <<< "$FOLDERS"; then
        if yes_to "Create a \"Phone Calls\" folder in OpenWhispr and file phone calls there?"; then
          if "$NODE" "$CLI" --local folders create --name "Phone Calls" >/dev/null 2>&1; then say "Folder created."; else say "That didn't work. Create the folder in OpenWhispr yourself; the name is enough."; fi
        fi
      fi
    fi
  fi
fi

# ── Does it all work? ──
step "Check"
"$NODE" "$DEST/openwhispr-webhook.mjs" --check
say
say "Check again later:  \"$NODE\" \"$DEST/openwhispr-webhook.mjs\" --check"
say "Settings:           $DEST/.env"
say "Log:                $LOG"
