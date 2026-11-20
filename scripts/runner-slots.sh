# shellcheck shell=bash
# Parallel runner slots (added 2026-11-20). Sourced by scripts/agent-parallel.sh (the cron entry)
# and by scripts/agent-runner.sh when it runs inside a slot (SLOT=N). The same file is used in
# cookieask and organicseoops.
#
# Layout (all under the main checkout, git-ignored through /.agent/):
#   .agent/parallel          number of slots to keep busy (scripts/agent-cron.sh parallel N)
#   .agent/slots/slotN/      git worktree on branch runner/slotN; its own .agent/ holds that slot's
#                            lock, logs, review files, fail streak and window pid
#   .agent/claims/slotN      the task slot N is working on (one line, the task id)
#   .agent/parked            tasks set aside after MAX_FAILS failed runs (one id per line); their
#                            work is saved in .agent/parked-work/<id>-<stamp>.patch
# Flow: the dispatcher resets an idle slot to the base branch and starts its runner. The runner
# picks the first ready task that no other slot holds and that is in a different plan phase than
# every claimed task (two tasks in one phase tend to edit the same files and migrations), claims
# it, runs it in the worktree, and after a "done" (and an approved review) commits on runner/slotN,
# rebases onto the base branch and fast-forwards the main checkout. PLAN.md and the decision logs
# merge with git's union driver (.gitattributes), so Log lines from parallel runs never conflict.
# A rebase conflict keeps the work on branch runner/conflict-<task>-<stamp> and the task goes back
# to the queue.
# Requires: MAIN_DIR, BASE_BRANCH and log().

SLOTS_DIR="$MAIN_DIR/.agent/slots"
CLAIMS_DIR="$MAIN_DIR/.agent/claims"
PARKED_FILE="$MAIN_DIR/.agent/parked"
mkdir -p "$SLOTS_DIR" "$CLAIMS_DIR"

slot_dir() { echo "$SLOTS_DIR/slot$1"; }
slot_branch() { echo "runner/slot$1"; }
slot_claim_of() { cat "$CLAIMS_DIR/slot$1" 2>/dev/null; }
slot_clean() { [ -z "$(git -C "$1" status --porcelain 2>/dev/null)" ]; }
# Commits on the slot branch that the base branch doesn't have yet.
slot_ahead() { [ -n "$(git -C "$MAIN_DIR" rev-list "$BASE_BRANCH..$(slot_branch "$1")" 2>/dev/null | head -1)" ]; }
slot_running() {  # the slot's runner holds its lock while it runs
  local lock; lock="$(slot_dir "$1")/.agent/lock"
  [ -f "$lock" ] || return 1
  ! flock -n "$lock" true 2>/dev/null
}

# Ids held by slots other than $1, and parked ids, space separated.
slot_taken_ids() {
  local f me="slot$1" out=""
  for f in "$CLAIMS_DIR"/slot*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = "$me" ] && continue
    out+=" $(cat "$f")"
  done
  [ -f "$PARKED_FILE" ] && out+=" $(tr '\n' ' ' < "$PARKED_FILE")"
  echo "$out"
}
# Plan phases (C5 for C5.1, C05.2c -> 5) that other slots are working in.
slot_busy_groups() {
  local f me="slot$1" out=""
  for f in "$CLAIMS_DIR"/slot*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = "$me" ] && continue
    out+=" $(sed -nE 's/^C0*([0-9]+).*/\1/p' "$f")"
  done
  echo "$out"
}
slot_set_claim() { echo "$2" > "$CLAIMS_DIR/slot$1"; }
slot_release() { rm -f "$CLAIMS_DIR/slot$1"; }

# Rebase slot $1's branch onto the base branch and fast-forward the main checkout to it.
# Returns 0 = integrated (or nothing to do), 1 = still pending (retry later), 2 = conflict (work
# kept on a runner/conflict-* branch, slot reset, claim released).
slot_integrate() {
  local k="$1" wt br id stamp keep fd
  wt="$(slot_dir "$k")"; br="$(slot_branch "$k")"
  slot_ahead "$k" || return 0
  exec {fd}>"$MAIN_DIR/.agent/integrate.lock"
  flock "$fd"
  if [ "$(git -C "$MAIN_DIR" branch --show-current)" != "$BASE_BRANCH" ]; then
    log "integrate: slot $k waits: the main checkout is not on $BASE_BRANCH"; exec {fd}>&-; return 1
  fi
  local why=""
  if ! git -C "$wt" rebase -q "$BASE_BRANCH" >/dev/null 2>&1; then
    git -C "$wt" rebase --abort >/dev/null 2>&1
    why="conflicts with $BASE_BRANCH"
  else
    why="$(slot_migration_clash "$wt")"
  fi
  if [ -n "$why" ]; then
    id="$(slot_claim_of "$k")"; stamp="$(date +%Y%m%d-%H%M%S)"
    keep="runner/conflict-${id:-slot$k}-$stamp"
    git -C "$wt" branch -f "$keep" HEAD >/dev/null 2>&1
    git -C "$wt" reset -q --hard "$BASE_BRANCH"
    slot_release "$k"
    log "integrate: slot $k ${id:-?} $why; work kept on branch $keep, task back in the queue"
    exec {fd}>&-; return 2
  fi
  if git -C "$MAIN_DIR" merge --ff-only -q "$br" >/dev/null 2>&1; then
    log "integrate: slot $k -> $BASE_BRANCH $(git -C "$MAIN_DIR" log --oneline -1 | cut -c1-120)"
    slot_release "$k"
    exec {fd}>&-; return 0
  fi
  log "integrate: slot $k waits: the main checkout could not fast-forward (local edits to the same files?)"
  exec {fd}>&-; return 1
}

# Two slots can each add migration 00NN to the same Django app: the file names differ, so the
# rebase is clean, but the app then has two leaf migrations. Prints the clash, or nothing.
slot_migration_clash() {
  local wt="$1" f dir num
  while IFS= read -r f; do
    [[ "$f" =~ ^(.*/migrations)/([0-9]{4})_[^/]*\.py$ ]] || continue
    dir="${BASH_REMATCH[1]}"; num="${BASH_REMATCH[2]}"
    if [ "$(find "$wt/$dir" -maxdepth 1 -name "${num}_*.py" | wc -l)" -gt 1 ]; then
      echo "adds migration $f, but $BASE_BRANCH already has another ${num}_* in $dir"; return
    fi
  done < <(git -C "$wt" diff --name-only --diff-filter=A "$BASE_BRANCH..HEAD")
}

# Set the current task of slot $1 aside: save its uncommitted work as a patch, reset the slot.
slot_park() {
  local k="$1" wt id stamp patch
  wt="$(slot_dir "$k")"; id="$(slot_claim_of "$k")"; stamp="$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$MAIN_DIR/.agent/parked-work"
  patch="$MAIN_DIR/.agent/parked-work/${id:-slot$k}-$stamp.patch"
  git -C "$wt" add -A >/dev/null 2>&1
  git -C "$wt" diff --cached --binary HEAD > "$patch" 2>/dev/null
  git -C "$wt" reset -q --hard HEAD
  [ -n "$id" ] && echo "$id" >> "$PARKED_FILE"
  slot_release "$k"
  log "parked: slot $k ${id:-?} after repeated failures; work saved in ${patch#"$MAIN_DIR"/} (remove the id from .agent/parked to retry)"
}
