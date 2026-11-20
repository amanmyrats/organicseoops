#!/usr/bin/env bash
# Turns the OrganicSEOOps runner (D465) on or off in your user crontab.
#   scripts/agent-cron.sh enable | disable | status | pause | resume
#   scripts/agent-cron.sh parallel [N]   show or set how many slots run at once (1-8)
# Cron calls scripts/agent-parallel.sh every 2 minutes (odd minutes), which runs
# scripts/agent-runner.sh in N git worktrees (.agent/slots/slotN), each with its own Docker stack.
# Lowering N lets the extra slots finish the task they hold, then they stop.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="$SCRIPT_DIR/agent-parallel.sh"
STATE_DIR="$(dirname "$SCRIPT_DIR")/.agent"
MARK="# organicseoops-runner"
LINE="1-59/2 * * * * $RUNNER >/dev/null 2>&1 $MARK"

current() { crontab -l 2>/dev/null || true; }
others() { current | grep -vF "$MARK" || true; }

case "${1:-status}" in
  enable)
    { others; echo "$LINE"; } | crontab -
    echo "enabled: dispatcher every 2 minutes" ;;
  disable)
    others | crontab -
    echo "disabled" ;;
  parallel)
    if [ -n "${2:-}" ]; then
      case "$2" in [1-8]) ;; *) echo "N must be 1-8"; exit 2 ;; esac
      mkdir -p "$STATE_DIR"; echo "$2" > "$STATE_DIR/parallel"
    fi
    echo "parallel: $(cat "$STATE_DIR/parallel" 2>/dev/null || echo 1) slot(s)" ;;
  pause)
    mkdir -p "$STATE_DIR"; touch "$STATE_DIR/PAUSE"; echo "paused (cron stays, runs skip)" ;;
  resume)
    rm -f "$STATE_DIR/PAUSE"; echo "resumed" ;;
  status)
    if current | grep -qF "$MARK"; then echo "cron: enabled"; else echo "cron: disabled"; fi
    [ -f "$STATE_DIR/PAUSE" ] && echo "paused: yes" || echo "paused: no"
    echo "parallel: $(cat "$STATE_DIR/parallel" 2>/dev/null || echo 1) slot(s)"
    for c in "$STATE_DIR"/claims/slot*; do [ -f "$c" ] && echo "  $(basename "$c"): $(cat "$c")"; done
    [ -s "$STATE_DIR/parked" ] && echo "parked tasks: $(tr '\n' ' ' < "$STATE_DIR/parked")"
    echo "--- last runner log lines:"
    tail -n 8 "$STATE_DIR/runner.log" 2>/dev/null || echo "(no runs yet)" ;;
  *) echo "usage: $0 enable|disable|status|pause|resume|parallel [N]"; exit 2 ;;
esac
