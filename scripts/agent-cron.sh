#!/usr/bin/env bash
# Turns the 7-minute OrganicSEOOps runner (D465) on or off in your user crontab.
#   scripts/agent-cron.sh enable | disable | status | pause | resume
# Cron's */7 fires at minutes 0,7,...,56 of each hour, so the gap across the hour is 4 minutes.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="$SCRIPT_DIR/agent-runner.sh"
STATE_DIR="$(dirname "$SCRIPT_DIR")/.agent"
MARK="# organicseoops-runner"
LINE="*/7 * * * * $RUNNER >/dev/null 2>&1 $MARK"

current() { crontab -l 2>/dev/null || true; }
others() { current | grep -vF "$MARK" || true; }

case "${1:-status}" in
  enable)
    { others; echo "$LINE"; } | crontab -
    echo "enabled: runs every 7 minutes" ;;
  disable)
    others | crontab -
    echo "disabled" ;;
  pause)
    mkdir -p "$STATE_DIR"; touch "$STATE_DIR/PAUSE"; echo "paused (cron stays, runs skip)" ;;
  resume)
    rm -f "$STATE_DIR/PAUSE"; echo "resumed" ;;
  status)
    if current | grep -qF "$MARK"; then echo "cron: enabled"; else echo "cron: disabled"; fi
    [ -f "$STATE_DIR/PAUSE" ] && echo "paused: yes" || echo "paused: no"
    echo "--- last runner log lines:"
    tail -n 8 "$STATE_DIR/runner.log" 2>/dev/null || echo "(no runs yet)" ;;
  *) echo "usage: $0 enable|disable|status|pause|resume"; exit 2 ;;
esac
