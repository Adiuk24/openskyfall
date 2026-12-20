#!/bin/sh
# End to end: the real opensky-brain (fake model script) + opensky-client in background mode + FixtureApp.
# Types "Jev" into the fixture's search field and presses Search through the brain's command path
# (safety gate, computer.commands, acks), then reads the result back over AX. Input goes only to FixtureApp.
# Needs app/build from app/scripts/build-app.sh and brain/dist/opensky-brain. Random port; no network; no real keys.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP="$ROOT/app/build"; CL="$APP/opensky-client"
D="${E2E_DIR:-${TMPDIR:-/tmp}/openskyfall-e2e}"; mkdir -p "$D"
PORT=$((30000 + $$ % 20000))
cleanup() { for p in ${CLIENTPID:-} ${BRAINPID:-} ${FIXPID:-}; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT INT TERM
unset $(env | grep -oE '^[A-Z_]*API_KEY' | tr '\n' ' ') 2>/dev/null || true

pkill -x FixtureApp 2>/dev/null || true; sleep 1  # a left-over fixture would take the clicks
# Whatever app is in front now (Chrome, say) goes back in front once the fixture is up: Background mode must work then.
OTHER="$(osascript -e 'tell application "System Events" to get name of first process whose frontmost is true' 2>/dev/null || echo "")"
open -n "$APP/FixtureApp.app"   # plain open: a -g launch gets no window
FIELD=""; BUTTON=""
for _ in $(seq 60); do  # wait until the window is really there, not a fixed sleep
  FIXPID="$(pgrep -nx FixtureApp || true)"
  FIELD="$("$CL" locate --app FixtureApp --id search-field --in-app-frame 2>/dev/null || true)"
  BUTTON="$("$CL" locate --app FixtureApp --id search-button --in-app-frame 2>/dev/null || true)"
  [ -n "$FIELD" ] && [ -n "$BUTTON" ] && break; sleep 0.25
done
[ -n "$OTHER" ] && [ "$OTHER" != FixtureApp ] && osascript -e "tell application \"$OTHER\" to activate" >/dev/null 2>&1 || true
sleep 4  # long enough for a full-screen app in front to take the fixture window off screen (another Space)
echo "field=$FIELD button=$BUTTON"
# E2E_PROVIDER=free:auto runs a real model (public keyless services) instead of the scripted one; E2E_WAIT = seconds to wait.
PROVIDER="${E2E_PROVIDER:-fake:scripted}"; WAIT="${E2E_WAIT:-12}"
# E2E_PLAN: the scripted model's reply ($FIELD and $BUTTON are replaced); E2E_RESULT: the label that must show at the end.
RESULT_WANT="${E2E_RESULT:-Results for Jev}"
if [ -n "${E2E_PLAN:-}" ]; then printf '%b\n' "$E2E_PLAN" | sed "s/\$FIELD/$FIELD/g; s/\$BUTTON/$BUTTON/g" > "$D/script.txt"
else printf 'click %s\ntype "Jev"\nclick %s\nwait 300\ndone "searched Jev"\n' "$FIELD" "$BUTTON" > "$D/script.txt"; fi
OPENSKY_FAKE_SCRIPT_FILE="$D/script.txt" "$ROOT/brain/dist/opensky-brain" serve --port "$PORT" --provider "$PROVIDER" >"$D/brain.log" 2>&1 &
BRAINPID=$!; for _ in $(seq 100); do grep -q listening "$D/brain.log" && break; sleep 0.1; done
FRONT_BEFORE="$(osascript -e 'tell application "System Events" to get name of first process whose frontmost is true' 2>/dev/null || echo ?)"
"$CL" connect --brain "ws://127.0.0.1:$PORT" --mode background --target-app FixtureApp --capture app --confirm yes --once $((WAIT + 13)) --text "${E2E_TEXT:-search the fixture for Jev}" >"$D/client.log" 2>&1 &
CLIENTPID=$!
for _ in $(seq $((WAIT * 4))); do grep -q "task .* done\|task .* stopped\|error" "$D/client.log" 2>/dev/null && break; sleep 0.25; done; sleep 1
FRONT_AFTER="$(osascript -e 'tell application "System Events" to get name of first process whose frontmost is true' 2>/dev/null || echo ?)"
VALUE="$("$CL" read --app FixtureApp --id search-field || true)"; RESULT="$("$CL" read --app FixtureApp --id result-label || true)"
grep -E "session.created|cmd |nack|error|safety|done" "$D/client.log" | head -20 || true
echo "field=[$VALUE] result=[$RESULT] frontmost before=[$FRONT_BEFORE] after=[$FRONT_AFTER]"
[ "$RESULT" = "$RESULT_WANT" ] && echo PASS || { echo FAIL; exit 1; }
