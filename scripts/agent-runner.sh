#!/usr/bin/env bash
# Unattended runner for docs/RUNNER_PLAN.md (D465). Cron calls it every 7 minutes (see agent-cron.sh).
# Modelled on the airporttransfer mobile runner. Each call does at most one plan task with
# Claude Code, and only when all of these hold:
#   - no PAUSE file in .agent/
#   - no other runner is active (flock)
#   - no other Claude Code session in this repo is busy (~/.claude/sessions registry)
#   - nobody else has edited the repo in the last IDLE_MIN minutes
#   - RUNNER_PLAN.md still has an open task
#   - 5-hour Claude usage is below USAGE_LIMIT_5H (95%) and weekly below USAGE_LIMIT_7D (90%)
# DRY_RUN=1 runs every check (including the usage probe) but doesn't start the coding run.
#
# Visible runs: when a desktop session is logged in, the run opens in its own GNOME Terminal
# window as a normal interactive Claude Code session. The window stays open after the task so
# you can read it, and is closed when the next run starts. Without a desktop session (or with
# WINDOW=0) the run is headless (`claude -p`). Either way the session is saved and can be
# reopened with `claude --resume`.
#
# Models (trial since 2026-11-17, see scripts/runner-models.sh): RUN_MODEL=auto routes each task.
# Sonnet 5.5 (--effort high) writes the code; security/tenancy/RLS/auth/billing tasks, `[opus]` tasks
# and a task Sonnet failed once go to Opus 5.5. An Opus review checks every Sonnet "done" (runs
# don't commit here, so a rejected review unticks the task for the next run to fix). The executor
# can consult Fable 5.2 through the advisor tool (--advisor). ADVISOR_MODEL= (empty) turns the
# advisor off. RUN_MODEL=opus REVIEW=0 is the setup before the trial.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PLAN_FILE="docs/RUNNER_PLAN.md"
STATE_DIR="${STATE_DIR:-$REPO_DIR/.agent}"
LOG_DIR="$STATE_DIR/logs"
RUNNER_LOG="$STATE_DIR/runner.log"
USAGE_FILE="$STATE_DIR/usage.json"
LAST_END="$STATE_DIR/last-run-end"
WINDOW_PID="$STATE_DIR/window.pid"
SESSIONS_DIR="${SESSIONS_DIR:-$HOME/.claude/sessions}"  # Claude Code session registry (busy check)

USAGE_LIMIT_5H="${USAGE_LIMIT_5H:-${USAGE_LIMIT:-0.95}}"  # skip when the 5-hour window is at/above this
USAGE_LIMIT_7D="${USAGE_LIMIT_7D:-${USAGE_LIMIT:-0.90}}"  # skip when the weekly window is at/above this (USAGE_LIMIT sets both)
USAGE_MAX_AGE_MIN="${USAGE_MAX_AGE_MIN:-15}"  # refresh usage with a tiny probe when older
IDLE_MIN="${IDLE_MIN:-10}"                    # someone else edited the repo within this many minutes -> skip
RUN_TIMEOUT_MIN="${RUN_TIMEOUT_MIN:-60}"
DRY_RUN="${DRY_RUN:-0}"
WINDOW="${WINDOW:-1}"                         # 1 = visible terminal when a desktop session exists
RUN_MODEL="${RUN_MODEL-auto}"                 # executor: auto = route per task (runner-models.sh), or a model
SONNET_TRIES="${SONNET_TRIES:-1}"             # Sonnet attempts per task before Opus (rule 11 blocks after 2 INCOMPLETE)
REVIEW_EXTRA="${REVIEW_EXTRA:-Also check Runner rule 5 (every query, endpoint, job, cache key and export is project-scoped; roles enforced; paid providers off by default) and, for every new customer/project-owned model, the rule 6 wiring (customer_inventory, customer_export digest, deletion/closure, job recovery) and migrations.}"
ADVISOR_MODEL="${ADVISOR_MODEL-fable}"        # advisor; empty = no advisor

# Cron starts with a bare PATH: find node/claude from nvm.
NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$LOG_DIR"
[ -f "$LAST_END" ] || touch -d '2000-01-01' "$LAST_END"
log() { echo "$(date '+%F %T') $*" >> "$RUNNER_LOG"; [ "$DRY_RUN" = 1 ] && echo "$*"; return 0; }

# 1. Kill switch.
if [ -f "$STATE_DIR/PAUSE" ]; then log "skip: paused (scripts/agent-cron.sh resume)"; exit 0; fi

# 2. One runner at a time; the lock is released automatically if the process dies.
exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then log "skip: another runner is active"; exit 0; fi

cd "$REPO_DIR" || exit 1

# 3a. Another Claude Code session in this repo is busy (you working interactively, or a stray run).
#     The runner's own previous window is idle once its task ended, so it doesn't block.
busy="$(python3 -I - "$REPO_DIR" "$SESSIONS_DIR" <<'PY'
import glob, json, os, sys
repo, folder = sys.argv[1], sys.argv[2]
for path in glob.glob(os.path.join(folder, '*.json')):
    try:
        d = json.load(open(path))
        pid = int(d.get('pid') or 0)
    except (OSError, ValueError, TypeError):
        continue
    if not pid or d.get('cwd') != repo or d.get('status') != 'busy':
        continue
    try:
        os.kill(pid, 0)
    except OSError:
        continue
    print(f"{pid} {d.get('name') or ''}".strip())
    break
PY
)"
if [ -n "$busy" ]; then log "skip: Claude session busy in this repo ($busy)"; exit 0; fi

# 3b. Someone else is editing: files changed after the last runner finished, within IDLE_MIN
#     minutes. Dependencies, build output, caches and runner state are ignored.
recent="$(find . \
  \( -name .git -o -name node_modules -o -name .angular -o -name dist -o -name __pycache__ \
     -o -name .venv -o -name .agent -o -name graphify-out -o -name test-results \
     -o -name playwright-report -o -name .pytest_cache -o -name .mypy_cache -o -name .credentials \) -prune \
  -o -type f -mmin "-$IDLE_MIN" -newer "$LAST_END" -print -quit 2>/dev/null)"
if [ -n "$recent" ]; then log "skip: repo edited recently by someone else ($recent)"; exit 0; fi

# 4. Anything left to do?
open_tasks="$(grep -cE '^- \[ \] \*\*C[0-9]' "$PLAN_FILE" || true)"
if [ "${open_tasks:-0}" -eq 0 ]; then log "skip: no open tasks in $PLAN_FILE"; exit 0; fi

# 4b. Network path. Cron starts without proxy variables; while the VPN is up, direct DNS can time
#    out. Try the local proxy first, then a direct connection; skip when both fail.
PROXY_URL="${PROXY_URL:-http://127.0.0.1:10809}"
API_URL="https://api.anthropic.com/v1/messages"
api_ok() { curl -s -o /dev/null -m 10 "$@" "$API_URL"; }  # any HTTP answer (even 405) counts
unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy ALL_PROXY all_proxy
if api_ok -x "$PROXY_URL"; then
  export HTTPS_PROXY="$PROXY_URL" HTTP_PROXY="$PROXY_URL" https_proxy="$PROXY_URL" http_proxy="$PROXY_URL"
  export NO_PROXY="localhost,127.0.0.0/8,::1" no_proxy="localhost,127.0.0.0/8,::1"
  NET="proxy"
elif api_ok --noproxy '*'; then
  NET="direct"
else
  log "skip: API unreachable via proxy ($PROXY_URL) and direct"; exit 0
fi

# Extracts the last rate_limit_event from a Claude stream-json file into usage.json.
save_usage() {
  python3 -I - "$1" "$USAGE_FILE" <<'PY'
import json, sys, time
src, dst = sys.argv[1], sys.argv[2]
info = None
with open(src, encoding='utf-8', errors='replace') as f:
    for line in f:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get('type') == 'rate_limit_event':
            info = d.get('rate_limit_info') or {}
if info is not None:
    windows = info.get('unifiedWindows') or {}
    with open(dst, 'w') as f:
        json.dump({'captured_at': int(time.time()), 'windows': windows}, f)
PY
}

# 5. Usage gate. Refresh with a minimal probe when the last reading is stale.
usage_age_min=999999
[ -f "$USAGE_FILE" ] && usage_age_min=$(( ( $(date +%s) - $(stat -c %Y "$USAGE_FILE") ) / 60 ))
if [ "$usage_age_min" -ge "$USAGE_MAX_AGE_MIN" ]; then
  probe="$LOG_DIR/probe.jsonl"
  timeout 120 claude -p "Reply with just: ok" --output-format stream-json --verbose --max-turns 1 \
    --model haiku --tools "" > "$probe" 2>/dev/null
  save_usage "$probe"
fi
verdict="$(python3 -I - "$USAGE_FILE" "$USAGE_LIMIT_5H" "$USAGE_LIMIT_7D" <<'PY'
import json, sys, time
path = sys.argv[1]
limits = {'five_hour': float(sys.argv[2]), 'seven_day': float(sys.argv[3])}
try:
    data = json.load(open(path))
except (OSError, ValueError):
    print('skip: no usage data (probe failed?)'); sys.exit()
now = time.time()
parts = []
for name in ('five_hour', 'seven_day'):
    w = (data.get('windows') or {}).get(name)
    if not w:
        continue
    used = float(w.get('utilization') or 0)
    if (w.get('resetsAt') or 0) <= now:
        used = 0.0  # that window has reset since the reading
    limit = limits[name]
    parts.append(f'{name}={used:.0%}')
    if used >= limit:
        print(f'skip: {name} usage {used:.0%} >= {limit:.0%}'); sys.exit()
    if w.get('status') == 'rejected' and used > 0:
        print(f'skip: {name} limit reached'); sys.exit()
print('ok: ' + ' '.join(parts))
PY
)"
if [[ "$verdict" == skip:* ]]; then log "$verdict"; exit 0; fi

PLAN_PATH="$REPO_DIR/$PLAN_FILE"
# shellcheck source=runner-models.sh
source "$SCRIPT_DIR/runner-models.sh"
trial_route   # TASK_ID, EXEC_MODEL, ROUTE_WHY, ATTEMPT, EXEC_ARGS
[ -n "$ADVISOR_MODEL" ] && EXEC_ARGS+=(--advisor "$ADVISOR_MODEL")
reviewer=none; [ "$REVIEW" = 1 ] && [ "$EXEC_MODEL" = sonnet ] && reviewer="$REVIEW_MODEL"
MODELS="model $EXEC_MODEL for $TASK_ID ($ROUTE_WHY, attempt $ATTEMPT), advisor ${ADVISOR_MODEL:-none}, review $reviewer"

if [ "$DRY_RUN" = 1 ]; then log "dry-run: would start a run ($verdict, $open_tasks open tasks, net $NET, $MODELS)"; exit 0; fi

# 6. One coding run.
stamp="$(date +%Y%m%d-%H%M%S)"

PROMPT="${RUN_PROMPT:-You are the unattended runner for OrganicSEOOps. Read AGENTS.md and docs/RUNNER_PLAN.md, then follow the \"Runner rules\" in docs/RUNNER_PLAN.md exactly: do only the first available task, run its check, update its checkbox and the Log in docs/RUNNER_PLAN.md, then stop. Never commit or push. Choose the recommended option for routine choices without asking. End your reply with one line: RESULT: <task id> <done|incomplete|blocked> - <short reason>.}"
PROMPT+="$(trial_prompt_note)"

CLAUDE_ARGS=(
  --allowedTools "Read" "Edit" "Write" "Glob" "Grep" "TodoWrite" "Agent"
    "WebFetch(domain:docs.dataforseo.com)" "WebFetch(domain:dataforseo.com)"
    "WebFetch(domain:developers.google.com)" "WebFetch(domain:support.google.com)"
    "WebFetch(domain:developers.cloudflare.com)" "WebFetch(domain:vercel.com)"
    "WebFetch(domain:docs.aws.amazon.com)" "WebFetch(domain:www.fastly.com)"
    "WebFetch(domain:docs.fastly.com)" "WebFetch(domain:developer.atlassian.com)"
    "WebFetch(domain:docs.github.com)"
    "Bash(cd *)" "Bash(ls *)" "Bash(cat *)" "Bash(head *)" "Bash(tail *)" "Bash(grep *)" "Bash(rg *)"
    "Bash(find *)" "Bash(wc *)" "Bash(sort *)" "Bash(diff *)" "Bash(mkdir *)" "Bash(cp *)" "Bash(mv *)"
    "Bash(touch *)" "Bash(sed -n *)" "Bash(chmod a+r *)" "Bash(date*)" "Bash(stat *)"
    "Bash(./backend-dev.sh *)" "Bash(npm *)" "Bash(npx *)" "Bash(node *)"
    "Bash(A11Y_CHANNEL=* npm *)" "Bash(python3 -m py_compile *)"
    "Bash(scripts/agent-cron.sh pause*)" "Bash(./scripts/agent-cron.sh pause*)"
    "Bash(git status*)" "Bash(git diff*)" "Bash(git log*)" "Bash(git show*)"
  --disallowedTools "AskUserQuestion" "Bash(git commit*)" "Bash(git push*)" "Bash(git reset*)"
    "Bash(git checkout*)" "Bash(git switch*)" "Bash(git restore*)" "Bash(git stash*)" "Bash(rm -rf*)"
    "Bash(ssh *)" "Bash(gh *)" "Bash(curl *)" "Bash(./backend-dev.sh down*)"
    "Read(./.credentials/**)" "Read(./backend/.env*)" "Read(./.env)" "Read(./.env.check-*)"
)
# CLAUDE_ARGS holds tools only; the Opus review derives its read-only tool list from it.
# Model, effort and advisor are in EXEC_ARGS (set by trial_route above).

# Last "RESULT: ..." line in a log/transcript, ignoring the template inside the prompt itself.
result_of() { grep -o 'RESULT: [^"\\]*' "$1" 2>/dev/null | grep -vF '<task id>' | tail -1; }

# Desktop session variables (cron has none), read from the running gnome-shell.
gui_env() {
  [ "$WINDOW" = 1 ] && command -v gnome-terminal >/dev/null || return 1
  local pid kv
  pid="$(pgrep -u "$(id -u)" -x gnome-shell | head -1)"
  [ -n "$pid" ] && [ -r "/proc/$pid/environ" ] || return 1
  while IFS= read -r -d '' kv; do
    case "$kv" in
      DISPLAY=*|WAYLAND_DISPLAY=*|XAUTHORITY=*|DBUS_SESSION_BUS_ADDRESS=*|XDG_RUNTIME_DIR=*) export "$kv" ;;
    esac
  done < "/proc/$pid/environ"
  [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]
}

# The previous run's window: its process is the interactive claude started with --session-id.
window_alive() {
  local p; p="$(cat "$WINDOW_PID" 2>/dev/null)" || return 1
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && ps -o args= -p "$p" 2>/dev/null | grep -q -- '--session-id'
}
close_window() {
  window_alive || { rm -f "$WINDOW_PID"; return 0; }
  local p; p="$(cat "$WINDOW_PID")"
  kill -HUP "$p" 2>/dev/null
  for _ in 1 2 3 4 5; do kill -0 "$p" 2>/dev/null || break; sleep 1; done
  kill -0 "$p" 2>/dev/null && kill -KILL "$p" 2>/dev/null
  rm -f "$WINDOW_PID"
}

trial_snapshot   # temp-index snapshot so the Opus review sees only this run's changes

if gui_env; then
  # Visible run in a GNOME Terminal window.
  close_window  # a new run is starting: close the previous run's window
  sid="$(cat /proc/sys/kernel/random/uuid)"
  done_flag="$STATE_DIR/done-$sid"
  transcript="$HOME/.claude/projects/$(printf '%s' "$REPO_DIR" | sed 's/[^A-Za-z0-9]/-/g')/$sid.jsonl"
  # A Stop hook marks the end of the task; the session itself stays open in the window.
  settings="{\"hooks\":{\"Stop\":[{\"hooks\":[{\"type\":\"command\",\"command\":\"touch '$done_flag'\"}]}]}}"
  launcher="$STATE_DIR/window-launch.sh"
  {
    echo '#!/usr/bin/env bash'
    echo "echo \$\$ > $(printf '%q' "$WINDOW_PID")"
    echo "export PATH=$(printf '%q' "$PATH")"
    echo 'unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_SSE_PORT HTTPS_PROXY HTTP_PROXY https_proxy http_proxy NO_PROXY no_proxy'
    if [ "$NET" = proxy ]; then
      echo "export HTTPS_PROXY=$PROXY_URL HTTP_PROXY=$PROXY_URL https_proxy=$PROXY_URL http_proxy=$PROXY_URL"
      echo "export NO_PROXY=localhost,127.0.0.0/8,::1 no_proxy=localhost,127.0.0.0/8,::1"
    fi
    echo "cd $(printf '%q' "$REPO_DIR") || exit 1"
    printf 'exec claude'
    printf ' %q' "$PROMPT" --session-id "$sid" --name "organicseoops runner $stamp" \
      --permission-mode dontAsk --settings "$settings" "${CLAUDE_ARGS[@]}" "${EXEC_ARGS[@]}"
    echo
  } > "$launcher"
  rm -f "$WINDOW_PID"
  log "start: $verdict, $open_tasks open tasks, net $NET, $MODELS, window, session $sid"

  if ! gnome-terminal --title "organicseoops runner $stamp" -- bash "$launcher" >/dev/null 2>&1; then
    log "end: could not open a terminal window"; exit 0
  fi
  for _ in $(seq 30); do window_alive && break; sleep 1; done
  if ! window_alive; then log "end: window did not start"; touch "$LAST_END"; exit 0; fi

  deadline=$(( $(date +%s) + RUN_TIMEOUT_MIN * 60 ))
  how="finished"
  while [ ! -f "$done_flag" ]; do
    if ! window_alive; then how="window closed before the task finished"; break; fi
    if [ "$(date +%s)" -ge "$deadline" ]; then how="timeout after ${RUN_TIMEOUT_MIN}m, window closed"; close_window; break; fi
    sleep 5
  done
  rm -f "$done_flag"
  touch "$LAST_END"
  result="$(result_of "$transcript")"
  log "end: $how ${result:-no RESULT line}"
  trial_after "$result"   # Opus review of a Sonnet "done"; a reject unticks the task
else
  # Headless run (no desktop session).
  run_log="$LOG_DIR/run-$stamp.jsonl"
  log "start: $verdict, $open_tasks open tasks, net $NET, $MODELS, headless, log $run_log"
  timeout "${RUN_TIMEOUT_MIN}m" claude -p "$PROMPT" \
    --output-format stream-json --verbose \
    --permission-mode dontAsk "${CLAUDE_ARGS[@]}" "${EXEC_ARGS[@]}" \
    > "$run_log" 2>&1
  code=$?
  save_usage "$run_log"
  touch "$LAST_END"
  result="$(result_of "$run_log")"
  log "end: exit $code ${result:-no RESULT line}"
  trial_after "$result"
fi

find "$LOG_DIR" -name 'run-*.jsonl' -mtime +14 -delete 2>/dev/null
exit 0
