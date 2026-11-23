# shellcheck shell=bash
# Model routing and Opus review for the unattended runner (trial started 2026-11-17).
# Sourced by scripts/agent-runner.sh, which defines REPO_DIR, STATE_DIR, LOG_DIR, PLAN_PATH,
# CLAUDE_ARGS (tools only, no model flags) and log() before sourcing it.
#
# RUN_MODEL=auto (default): Sonnet (--effort high) writes the code, except
#   - a task tagged `[opus]` in its plan line, or one that mentions security, tenancy, RLS, auth,
#     billing and similar (SENSITIVE_RE) -> Opus;
#   - a task that already failed SONNET_TRIES times (incomplete, timeout or rejected review) -> Opus.
#   A `[sonnet]` tag forces Sonnet unless the task already failed.
#   Failures count on the routed task, subtasks included (routed C23.1, run did C23.1b). Since
#   2026-11-23 a run that ticks any task line resets that count (the next subtask starts on Sonnet
#   again), and a run that only splits the task (adds task lines) counts as neither; neither kind
#   adds to fail-streak in agent-runner.sh, so splitting no longer pushes a slot towards parking.
# RUN_MODEL=opus (or sonnet, or a model id) uses that model for every task; RUN_MODEL=opus REVIEW=0
# is the setup from before the trial.
# After a Sonnet run reports done, REVIEW_MODEL (Opus) reviews exactly that run's changes
# (a temp-index snapshot taken before the run), read-only, and runs the task's Check again.
#   approve     -> the tick stays (CookieAsk then commits).
#   reject      -> the script unticks the task, appends a Log line (never starting with INCOMPLETE)
#                  and leaves the findings in .agent/review/feedback-<task>.md for the next run.
#   unavailable -> timeout, limits or no verdict: logged as "unreviewed", never as approved.
# Every decision is logged with a "trial:" prefix in .agent/runner.log.
# SENSITIVE_RE matches security meanings only: words with a harmless everyday meaning here
# (export, ingest, quota, integrity, signature, isolation, credentials:'omit') need a security
# context word next to them. Check the routes after changing it with the list command below.
# List the route of every open task: bash scripts/runner-models.sh list PLAN.md

SONNET_TRIES="${SONNET_TRIES:-1}"
REVIEW="${REVIEW:-1}"
REVIEW_MODEL="${REVIEW_MODEL:-opus}"
REVIEW_TIMEOUT_MIN="${REVIEW_TIMEOUT_MIN:-25}"
REVIEW_EXTRA="${REVIEW_EXTRA:-}"
SENSITIVE_RE="${SENSITIVE_RE:-row[- ]level|\\bRLS\\b|tenan(t|cy)|\\bsecurity\\b|billing|payment|checkout|subscription|stripe|paddle|\\bauth\\b|authenticat|authoriz|\\bMFA\\b|TOTP|password|\\bSSRF\\b|HMAC|\\bAPI keys?\\b|\\bcredentials?\\b(?!\\s*:)|encrypt|\\bsecrets?\\b|\\b(project|org|organization|scanner|network|process|sandbox|data) isolation|signing|signature verif|verif(y|ies|ied) (the )?signatures?|pentest|\\bCSRF\\b|integrity (proof|manifest|chain|hash)|subresource integrity|tamper|erasure|abuse|rate[- ]limit|token buckets?|untrusted (input|text|html|content|data|urls?|markup)|\\bXSS\\b|injection}"

# Tools the reviewer must not have even though the executor does (it stays read-only).
REVIEW_DROP=("Edit" "Write" "NotebookEdit" "Agent" "Bash(cp *)" "Bash(mv *)" "Bash(touch *)"
  "Bash(mkdir *)" "Bash(chmod +x *)" "Bash(chmod a+r *)" "Bash(.venv/bin/pip install *)"
  "Bash(backend/.venv/bin/pip install *)" "Bash(scripts/agent-cron.sh pause*)"
  "Bash(./scripts/agent-cron.sh pause*)")

# Both models write subshells, && chains and redirects, which don't-ask mode denies; every prompt
# carries these rules.
SHELL_RULES="Shell rules: this session runs in don't-ask mode with a command allowlist, and any Bash call that does not match it is denied. Run one plain allowlisted command per Bash call, starting with the program itself (for example scripts/check.sh, ./backend-dev.sh status, npm --prefix frontend run build, git diff). Never wrap commands in ( ), never chain them with && or ;, never use cd before a command, and never redirect output into files with > or tee; a pipe into head, tail, grep or wc is fine. If a call is denied, rewrite it in that plain form before giving up."

REVIEW_DIR="$STATE_DIR/review"
ATTEMPTS_FILE="$STATE_DIR/task-attempts"
SNAP_IDX="$STATE_DIR/pre-run.index"

_trial_py() {  # _trial_py MODE PLAN [extra args]; MODE = next | list | untick | count
  python3 -I - "$@" <<'PY'
import re, sys

mode, plan = sys.argv[1], sys.argv[2]
ID = r'C\d+(?:\.[0-9A-Za-z]+)*'
TASK = re.compile(r'^- \[([ xX])\] ((?:`\[[^\]]*\]` )*)\*\*(' + ID + r')(?![0-9A-Za-z]|\.[0-9A-Za-z])')
# Any task line, including indented subtasks (C23.1a under C23.1).
ANY_TASK = re.compile(r'^(\s*)- \[([ xX])\] ((?:`\[[^\]]*\]` )*)\*\*(' + ID + r')(?![0-9A-Za-z]|\.[0-9A-Za-z])')

text = open(plan, encoding='utf-8').read()
lines = text.split('\n')

if mode == 'count':  # "<task lines> <ticked task lines> <ticked ids...>", subtasks included
    found = [m for m in map(ANY_TASK.match, lines) if m]
    done = [m.group(4) for m in found if m.group(2) in 'xX']
    print(len(found), len(done), *done)
    sys.exit()

if mode == 'untick':
    tid = sys.argv[3]
    for i, line in enumerate(lines):
        m = ANY_TASK.match(line)
        if m and m.group(4) == tid and m.group(2) in 'xX':
            lines[i] = m.group(1) + '- [ ] ' + line[len(m.group(1)) + len('- [x] '):]
            tmp = plan + '.trial-tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                f.write('\n'.join(lines))
            import os
            os.replace(tmp, plan)
            print('unticked')
            break
    sys.exit()

attempts_path, tries, forced, sens = sys.argv[3], int(sys.argv[4]), sys.argv[5], sys.argv[6]
fails = {}
try:
    for row in open(attempts_path, encoding='utf-8'):
        parts = row.split()
        if len(parts) == 2 and parts[1].isdigit():
            fails[parts[0]] = int(parts[1])
except OSError:
    pass

# Tasks with their block (the line plus indented continuation lines).
tasks = []
for i, line in enumerate(lines):
    m = TASK.match(line)
    if not m:
        continue
    block = [line]
    for nxt in lines[i + 1:]:
        if nxt.startswith((' ', '\t')) and nxt.strip():
            block.append(nxt)
        else:
            break
    tasks.append({'id': m.group(3), 'done': m.group(1) in 'xX', 'tags': m.group(2), 'text': '\n'.join(block)})

known = {t['id'] for t in tasks}
ticked = {t['id'] for t in tasks if t['done']}

blocked = set()
bm = re.search(r'^## Blocked.*?(?=^## |\Z)', text, re.M | re.S)
if bm:
    blocked = set(re.findall(r'\*\*(' + ID + ')', bm.group(0)))

def needs(t):
    out = []
    for m in re.finditer(r'Needs:?\s+([^\n]*)', t['text']):
        seg = re.split(r'\.(?:\s+[A-Z`*(]|\s*$)', m.group(1), maxsplit=1)[0]
        out += re.findall(ID + r'(?![0-9A-Za-z])', seg)
    return out

def satisfied(n):
    if n in known:
        return n in ticked
    subs = [k for k in known if k.startswith(n) and len(k) > len(n) and k[len(n)].isalpha()]
    return all(s in ticked for s in subs)

def route(t):
    f = fails.get(t['id'], 0)
    body = t['text']
    if forced and forced != 'auto':
        return forced, 'RUN_MODEL=' + forced, f
    if '[opus]' in body:
        return 'opus', 'tagged [opus]', f
    if f >= tries:
        return 'opus', f'failed {f}x', f
    if '[sonnet]' in body:
        return 'sonnet', 'tagged [sonnet]', f
    m = re.search(sens, body, re.I)
    if m:
        return 'opus', f'sensitive ({m.group(0)})', f
    return 'sonnet', 'default', f

auto = [t for t in tasks if not t['done'] and not t['tags'] and t['id'] not in blocked]
if mode == 'list':
    for t in auto:
        model, why, f = route(t)
        ready = 'ready' if all(satisfied(n) for n in needs(t)) else 'waits'
        print(f"{t['id']:<10} {model:<7} {ready:<6} {why}")
    sys.exit()

# Parallel slots (runner-slots.sh): TRIAL_FORCE keeps a slot on the task whose work is still in its
# tree; TRIAL_EXCLUDE (ids held by other slots or parked) and TRIAL_BUSY_GROUPS (plan phases other
# slots work in) keep two slots off the same task and the same area.
import os
forced_id = os.environ.get('TRIAL_FORCE', '').strip()
exclude = set(os.environ.get('TRIAL_EXCLUDE', '').split())
busy = {int(g) for g in os.environ.get('TRIAL_BUSY_GROUPS', '').split() if g.isdigit()}
def group(tid):
    m = re.match(r'C0*(\d+)', tid)
    return int(m.group(1)) if m else -1
if forced_id:
    for t in tasks:
        # TRIAL_FORCE_DONE: a merge repair, whose re-applied work already ticked the task.
        if t['id'] == forced_id and (not t['done'] or os.environ.get('TRIAL_FORCE_DONE') == '1'):
            model, why, f = route(t)
            print(f"{t['id']}\t{model}\t{why}, continuing\t{f + 1}")
            sys.exit()
for t in auto:
    if t['id'] in exclude or group(t['id']) in busy:
        continue
    if all(satisfied(n) for n in needs(t)):
        model, why, f = route(t)
        print(f"{t['id']}\t{model}\t{why}\t{f + 1}")
        break
else:
    print('none\t' + (forced if forced and forced != 'auto' else 'opus') + '\tno available task\t1')
PY
}

# Sets TASK_ID, EXEC_MODEL, ROUTE_WHY, ATTEMPT and EXEC_ARGS.
trial_route() {
  local out
  out="$(_trial_py next "${ROUTE_PLAN:-$PLAN_PATH}" "$ATTEMPTS_FILE" "$SONNET_TRIES" "${RUN_MODEL:-auto}" "$SENSITIVE_RE")"
  IFS=$'\t' read -r TASK_ID EXEC_MODEL ROUTE_WHY ATTEMPT <<< "$out"
  [ -n "${EXEC_MODEL:-}" ] || { TASK_ID=none; EXEC_MODEL=opus; ROUTE_WHY="routing failed"; ATTEMPT=1; }
  EXEC_ARGS=(--model "$EXEC_MODEL" --effort high)
  # Task-line counts before the run, so trial_after can tell a split or a ticked subtask
  # (progress) from a run that got nowhere.
  TRIAL_PRE="$(_trial_py count "$PLAN_PATH" 2>/dev/null)"
  log "trial: route $TASK_ID -> $EXEC_MODEL ($ROUTE_WHY), attempt $ATTEMPT"
}

# Extra prompt text: shell rules for the allowlist (Sonnet tends to write subshells, && chains and
# redirects, which don't-ask mode denies), plus the review findings when an Opus review rejected
# the previous attempt at this task.
trial_prompt_note() {
  local fb="$REVIEW_DIR/feedback-$TASK_ID.md"
  printf ' %s Use the Read, Grep, Glob, Edit and Write tools for files, including Log lines.' "$SHELL_RULES"
  [ -f "$fb" ] || return 0
  printf ' An Opus review rejected the previous attempt at %s. Its changes are still in the working tree and its findings are in %s. Read that file first, fix every finding, then finish the task as the Runner rules say.' \
    "$TASK_ID" ".agent/review/feedback-$TASK_ID.md"
}

# Snapshot of the working tree in a temp index, so the review sees only this run's changes.
trial_snapshot() {
  rm -f "$SNAP_IDX" "$SNAP_IDX.r"
  [ "$REVIEW" = 1 ] && [ "$EXEC_MODEL" = sonnet ] || return 0
  cp "$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-path index)" "$SNAP_IDX" 2>/dev/null || true
  if ! GIT_INDEX_FILE="$SNAP_IDX" git -C "$REPO_DIR" add -A >/dev/null 2>&1; then
    rm -f "$SNAP_IDX"; log "trial: snapshot failed; this run can't be reviewed"
  fi
}

_trial_attempt() {  # _trial_attempt ID ok|fail
  local id="$1" what="$2" n
  [ -n "$id" ] && [ "$id" != none ] || return 0
  touch "$ATTEMPTS_FILE"
  n="$(awk -v id="$id" '$1==id {print $2}' "$ATTEMPTS_FILE")"
  grep -v -F -x -e "$id ${n:-0}" "$ATTEMPTS_FILE" > "$ATTEMPTS_FILE.tmp" 2>/dev/null || true
  mv "$ATTEMPTS_FILE.tmp" "$ATTEMPTS_FILE"
  [ "$what" = fail ] && echo "$id $(( ${n:-0} + 1 ))" >> "$ATTEMPTS_FILE"
  return 0
}

# Runs the Opus review. Sets REVIEW_VERDICT (approve|reject|unavailable) and REVIEW_SUMMARY.
_trial_review() {
  local id="$1" result="$2" stamp diff stat rlog
  REVIEW_VERDICT=unavailable; REVIEW_SUMMARY=""
  mkdir -p "$REVIEW_DIR"
  if [ ! -f "$SNAP_IDX" ]; then REVIEW_SUMMARY="no snapshot"; return; fi
  stamp="$(date +%Y%m%d-%H%M%S)"
  diff="$REVIEW_DIR/run-$stamp.diff"; stat="$REVIEW_DIR/run-$stamp.stat"; rlog="$LOG_DIR/review-$stamp.jsonl"
  cp "$SNAP_IDX" "$SNAP_IDX.r"
  GIT_INDEX_FILE="$SNAP_IDX.r" git -C "$REPO_DIR" add -N -A >/dev/null 2>&1
  GIT_INDEX_FILE="$SNAP_IDX.r" git -C "$REPO_DIR" diff --stat=200 > "$stat" 2>/dev/null
  GIT_INDEX_FILE="$SNAP_IDX.r" git -C "$REPO_DIR" diff > "$diff" 2>/dev/null
  rm -f "$SNAP_IDX.r"
  if [ ! -s "$diff" ]; then REVIEW_SUMMARY="the run changed no files"; fi
  if [ "$(stat -c %s "$diff")" -gt 400000 ]; then
    head -c 400000 "$diff" > "$diff.tmp" && mv "$diff.tmp" "$diff"
    echo "[diff cut at 400 KB; read the files listed in the stat for the rest]" >> "$diff"
  fi

  _trial_review_args
  _trial_review_run "$id" "$result" "$diff" "$stat" "$rlog"
}

# REVIEW_ARGS: the executor's tools minus anything that writes (REVIEW_DROP), Edit/Write denied.
_trial_review_args() {
  local a d skip mode=""
  REVIEW_ARGS=(--model "$REVIEW_MODEL" --effort high --permission-mode dontAsk)
  for a in "${CLAUDE_ARGS[@]}"; do
    case "$a" in
      --allowedTools) mode=allow; REVIEW_ARGS+=("$a"); continue ;;
      --disallowedTools) mode=deny; REVIEW_ARGS+=("$a" "Edit" "Write" "NotebookEdit" "Agent"); continue ;;
      --*) mode=""; REVIEW_ARGS+=("$a"); continue ;;
    esac
    if [ "$mode" = allow ]; then
      skip=0
      for d in "${REVIEW_DROP[@]}"; do [ "$a" = "$d" ] && skip=1 && break; done
      [ "$skip" = 1 ] && continue
    fi
    REVIEW_ARGS+=("$a")
  done
}

_trial_review_run() {
  local id="$1" result="$2" diff="$3" stat="$4" rlog="$5" prompt out retry="" fb="${FB_ID:-$1}"
  if [ -f "$REVIEW_DIR/feedback-$fb.md" ]; then
    retry=" This is a retry: an earlier review rejected $id with the findings in .agent/review/feedback-$fb.md, and the diff shows only the changes made since then. Judge the whole task, not just the fix (the earlier work is in the tree; git diff HEAD shows all uncommitted changes where runs commit), and confirm each earlier finding is resolved."
  fi
  prompt="You are the Opus reviewer for the unattended runner of this repository. A Sonnet run just reported \"$result\" for task $id in ${PLAN_PATH#"$REPO_DIR"/}. The script saved exactly that run's changes as a diff at ${diff#"$REPO_DIR"/} (file list: ${stat#"$REPO_DIR"/}). You are read-only: never edit, create or delete files, and never commit. Any 'reviewer' file-access limits in AGENTS.md (for example 'no tests') are for the specialist reviewer roles, not for you: you must run the task's Check. $SHELL_RULES Read files with the Read, Grep and Glob tools.${retry} Do this: 1) Read AGENTS.md, the Runner rules in ${PLAN_PATH#"$REPO_DIR"/} and task $id (its text, Needs, Check and any Contract). 2) Read the diff and, where needed, the changed files around it. 3) Run the task's Check yourself, within the plan's testing rules; don't trust the run's own report. 4) Judge: the change does what the task asks and stays in its scope; it is correct; the checks are real and pass; security, tenant/project isolation, role checks and input validation are intact; the plan's checkbox and Log line are honest.${REVIEW_EXTRA:+ $REVIEW_EXTRA} Approve unless you find a real defect: a bug, a missing part of the task, a failing, skipped or fake check, a security or isolation problem, or a broken Runner rule. Style preferences are not a reason to reject. If you reject, first list each finding with file:line and what to change, so the next run can fix it. End your reply with exactly one line, either 'REVIEW: approve - <one-line summary>' or 'REVIEW: reject - <one-line summary>'."

  log "trial: review $id by $REVIEW_MODEL, diff ${diff#"$REPO_DIR"/} ($(wc -l < "$stat") stat lines), log $rlog"
  ( cd "$REPO_DIR" && timeout "${REVIEW_TIMEOUT_MIN}m" claude -p "$prompt" \
      --output-format stream-json --verbose "${REVIEW_ARGS[@]}" ) > "$rlog" 2>&1
  local code=$?
  declare -F save_usage >/dev/null && save_usage "$rlog"
  out="$(python3 -I - "$rlog" "$REVIEW_DIR/last-review.md" <<'PY'
import json, re, sys
src, dst = sys.argv[1], sys.argv[2]
text = None
for line in open(src, encoding='utf-8', errors='replace'):
    try:
        d = json.loads(line)
    except ValueError:
        continue
    if d.get('type') == 'result':
        text = d.get('result') if not d.get('is_error') else None
if not text:
    print('unavailable\tno final result'); sys.exit()
open(dst, 'w', encoding='utf-8').write(text)
found = re.findall(r'^\W*REVIEW:\s*(approve|reject)\b\s*[-:–]?\s*(.*)$', text, re.M | re.I)
if not found:
    print('unavailable\tno REVIEW line'); sys.exit()
verdict, summary = found[-1]
print(verdict.lower() + '\t' + summary.strip().replace('\t', ' ')[:300])
PY
)"
  IFS=$'\t' read -r REVIEW_VERDICT REVIEW_SUMMARY <<< "$out"
  [ "$code" = 124 ] && [ "$REVIEW_VERDICT" = unavailable ] && REVIEW_SUMMARY="timeout after ${REVIEW_TIMEOUT_MIN}m"
  [ -n "$REVIEW_VERDICT" ] || REVIEW_VERDICT=unavailable
}

# After a run. Sets GATE to approved | rejected | unreviewed | opus | failed.
# Call with the run's RESULT line (empty when there was none).
#
# Attempts are counted on the routed task (TASK_ID), because that is what routing reads; the run
# itself often reports a subtask (routed C23.1, RESULT C23.1b). A run that ticks a task line counts
# as progress and resets the count, so the next subtask starts on Sonnet again; a run that only
# split the task (added task lines) is neither a failure nor a success.
trial_after() {
  local result="$1" id key pre_n pre_x pre_ids post_n post_x post_ids ticked=0 split=0 new_ids="" t saved
  TRIAL_PROGRESS=""   # tick | split for an unfinished run that moved the plan (after_run reads it)
  id="$(printf '%s' "$result" | sed -nE 's/^RESULT: (C[0-9][0-9A-Za-z.]*) .*/\1/p')"
  [ -n "$id" ] || id="$TASK_ID"
  [ "$id" != "$TASK_ID" ] && log "trial: note: routed $TASK_ID but the run did $id"
  key="$id"   # the routed task when the run reported it or one of its subtasks (C23.1 -> C23.1b)
  if [ -n "$TASK_ID" ] && [ "$TASK_ID" != none ] && [[ "$id" == "$TASK_ID" || "$id" =~ ^${TASK_ID//./\\.}[a-z] ]]; then
    key="$TASK_ID"
  fi
  FB_ID="$key"   # review feedback is keyed on the routed task, which trial_prompt_note reads
  read -r pre_n pre_x pre_ids <<< "${TRIAL_PRE:-}"
  read -r post_n post_x post_ids <<< "$(_trial_py count "$PLAN_PATH" 2>/dev/null)"
  for t in $post_ids; do [[ " $pre_ids " == *" $t "* ]] || new_ids+="${new_ids:+ }$t"; done
  if [[ "$pre_n$pre_x$post_n$post_x" =~ ^[0-9]+$ ]] && [ -n "$post_x" ] && [ -n "$pre_x" ]; then
    [ "$post_x" -gt "$pre_x" ] && ticked=1
    [ "$post_n" -gt "$pre_n" ] && split=1
  fi
  if [[ ! "$result" =~ ^RESULT:\ C[0-9][0-9A-Za-z.]*\ done ]]; then
    GATE=failed
    if [[ "$result" == "RESULT: none"* ]]; then :
    elif [ "$ticked" = 1 ] && [ -n "$new_ids" ] && [ "$EXEC_MODEL" = sonnet ] && [ "$REVIEW" = 1 ]; then
      # Sonnet ticked subtasks but did not finish: review that work now, or the next run's "done"
      # would carry it into a commit unreviewed.
      saved="$REVIEW_EXTRA"
      REVIEW_EXTRA+=" This run did not finish $key: it ticked only $new_ids and left the rest open. Review only the work for those ticked lines and run the checks that cover them; the rest of $key being open, and its full Check not passing yet, are expected and not a reason to reject."
      _trial_review "$key" "$result"
      REVIEW_EXTRA="$saved"
      if [ "$REVIEW_VERDICT" = reject ]; then
        _trial_attempt "$key" fail
        cp "$REVIEW_DIR/last-review.md" "$REVIEW_DIR/feedback-$key.md"
        for t in $new_ids; do _trial_py untick "$PLAN_PATH" "$t" >/dev/null; done
        [ -n "$(tail -c1 "$PLAN_PATH")" ] && echo >> "$PLAN_PATH"
        echo "$(date '+%F %H:%M') | $key | REVIEW-REJECTED by the Opus review, so $new_ids is unticked again: ${REVIEW_SUMMARY:-see findings}. Findings: .agent/review/feedback-$key.md; the work stays in the tree for the next run to fix | rejected" >> "$PLAN_PATH"
      else
        TRIAL_PROGRESS=tick; _trial_attempt "$key" ok
        log "trial: note: $key not finished; ticked $new_ids reviewed ($REVIEW_VERDICT); counted as progress"
      fi
    elif [ "$ticked" = 1 ]; then
      TRIAL_PROGRESS=tick; _trial_attempt "$key" ok; log "trial: note: $key not finished but the run ticked $new_ids; counted as progress"
    elif [ "$split" = 1 ]; then
      TRIAL_PROGRESS=split; log "trial: note: $key split into new task lines; not counted as a failure"
    else
      _trial_attempt "$key" fail
    fi
  elif [ "$EXEC_MODEL" != sonnet ] || [ "$REVIEW" != 1 ]; then
    GATE=opus; [ "$EXEC_MODEL" = sonnet ] && GATE=unreviewed
    _trial_attempt "$key" ok; [ "$id" != "$key" ] && _trial_attempt "$id" ok
    rm -f "$REVIEW_DIR/feedback-$key.md"
  else
    _trial_review "$id" "$result"
    case "$REVIEW_VERDICT" in
      approve)
        GATE=approved; _trial_attempt "$key" ok; [ "$id" != "$key" ] && _trial_attempt "$id" ok
        rm -f "$REVIEW_DIR/feedback-$key.md" ;;
      reject)
        GATE=rejected; _trial_attempt "$key" fail
        cp "$REVIEW_DIR/last-review.md" "$REVIEW_DIR/feedback-$key.md"
        _trial_py untick "$PLAN_PATH" "$id" >/dev/null
        [ -n "$(tail -c1 "$PLAN_PATH")" ] && echo >> "$PLAN_PATH"
        echo "$(date '+%F %H:%M') | $id | REVIEW-REJECTED by the Opus review, so the task is unticked again: ${REVIEW_SUMMARY:-see findings}. Findings: .agent/review/feedback-$key.md; the work stays in the tree for the next run to fix | rejected" >> "$PLAN_PATH"
        ;;
      *)
        GATE=unreviewed; _trial_attempt "$key" ok; [ "$id" != "$key" ] && _trial_attempt "$id" ok ;;
    esac
  fi
  rm -f "$SNAP_IDX" "$SNAP_IDX.r"
  touch "$LAST_END"   # the review and the untick must not trip the "edited recently" gate
  log "trial: outcome $id executor=$EXEC_MODEL attempt=$ATTEMPT gate=$GATE${REVIEW_SUMMARY:+ ($REVIEW_SUMMARY)}"
}

if [ "${BASH_SOURCE[0]}" = "$0" ] && [ "${1:-}" = list ]; then
  _trial_py list "${2:-PLAN.md}" "${ATTEMPTS_FILE:-/dev/null}" "$SONNET_TRIES" "${RUN_MODEL:-auto}" "$SENSITIVE_RE"
fi
