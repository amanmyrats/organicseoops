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
# Conflict handling (2026-11-21):
#  - SLOT_BASE_WINS: files every run may touch but no task depends on (status pages). When a rebase
#    conflicts only in these, the base branch's version wins and the integration goes on.
#  - Any other conflict (or a migration-number clash) no longer throws the finished work away: the
#    slot is reset to the base branch, the work comes back as uncommitted changes with conflict
#    markers, the slot keeps its claim, and its next run resolves the markers instead of redoing
#    the task (prompt from slot_conflict_prompt). A backup stays on runner/conflict-<task>-<stamp>.
SLOT_BASE_WINS="${SLOT_BASE_WINS:-docs/IMPLEMENTATION_STATE.md}"
SLOT_CONFLICT_NOTE=".agent/conflict-note"   # inside the slot worktree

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
slot_release() { rm -f "$CLAIMS_DIR/slot$1" "$(slot_dir "$1")/$SLOT_CONFLICT_NOTE"; }

_slot_base_wins() { [[ " $SLOT_BASE_WINS " == *" $1 "* ]]; }
_slot_unmerged() { git -C "$1" diff --name-only --diff-filter=U | sort -u; }

# Finishes a stopped rebase in $1 when every conflicted file is in SLOT_BASE_WINS (in a rebase,
# "ours" is the base branch). Prints nothing on success; otherwise aborts the rebase and prints why.
slot_rebase_autoresolve() {
  local wt="$1" f bad n=0 rm rd
  rm="$(git -C "$wt" rev-parse --path-format=absolute --git-path rebase-merge)"
  rd="$(git -C "$wt" rev-parse --path-format=absolute --git-path rebase-apply)"
  while [ -d "$rm" ] || [ -d "$rd" ]; do
    n=$((n + 1)); [ "$n" -gt 200 ] && break
    bad=""
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if _slot_base_wins "$f" && git -C "$wt" checkout --ours -- "$f" 2>/dev/null; then
        git -C "$wt" add -- "$f"
      else
        bad+=" $f"
      fi
    done < <(_slot_unmerged "$wt")
    if [ -n "$bad" ]; then
      git -C "$wt" rebase --abort >/dev/null 2>&1; echo "conflicts with $BASE_BRANCH in$bad"; return
    fi
    GIT_EDITOR=true git -C "$wt" rebase --continue >/dev/null 2>&1 && continue
    # Nothing left of this commit once the base version won (it only touched those files): drop it.
    [ -z "$(_slot_unmerged "$wt")" ] && GIT_EDITOR=true git -C "$wt" rebase --skip >/dev/null 2>&1 && continue
    git -C "$wt" rebase --abort >/dev/null 2>&1; echo "conflicts with $BASE_BRANCH (rebase could not continue)"; return
  done
  if [ -d "$rm" ] || [ -d "$rd" ]; then
    git -C "$wt" rebase --abort >/dev/null 2>&1; echo "conflicts with $BASE_BRANCH (rebase did not finish)"
  fi
}

# The finished work of slot $1 did not integrate ($2 = why). Keep a backup branch, reset the slot to
# the base branch and bring the work back as uncommitted changes (conflict markers where it
# clashes), so the slot's next run only has to resolve them. Keeps the claim.
slot_conflict_reapply() {
  local k="$1" why="$2" wt id stamp keep files f
  wt="$(slot_dir "$k")"; id="$(slot_claim_of "$k")"; stamp="$(date +%Y%m%d-%H%M%S)"
  keep="runner/conflict-${id:-slot$k}-$stamp"
  git -C "$wt" branch -f "$keep" HEAD >/dev/null 2>&1
  git -C "$wt" reset -q --hard "$BASE_BRANCH"
  git -C "$wt" merge --squash --no-commit "$keep" >/dev/null 2>&1
  for f in $(_slot_unmerged "$wt"); do
    _slot_base_wins "$f" && git -C "$wt" checkout --ours -- "$f" 2>/dev/null && git -C "$wt" add -- "$f"
  done
  files="$(_slot_unmerged "$wt" | tr '\n' ' ')"
  # Plain modified/untracked files (no half-merged index) are easier for the next session.
  git -C "$wt" reset -q
  rm -f "$(git -C "$wt" rev-parse --path-format=absolute --git-path SQUASH_MSG)"
  if [ -z "$id" ] || slot_clean "$wt"; then
    slot_release "$k"
    log "integrate: slot $k ${id:-?} $why; could not re-apply the work, so it stays on branch $keep and the task is back in the queue"
    return
  fi
  mkdir -p "$wt/.agent"
  printf 'id=%s\nwhy=%s\nbranch=%s\nfiles=%s\n' "$id" "$why" "$keep" "$files" > "$wt/$SLOT_CONFLICT_NOTE"
  local where="no conflict markers"; [ -n "${files// /}" ] && where="conflict markers in ${files% }"
  log "integrate: slot $k $id $why; work re-applied on top of $BASE_BRANCH ($where), backup $keep; the next run in this slot resolves it"
}

# Prompt text for a run that has to resolve a re-applied conflict (empty when there is none).
slot_conflict_prompt() {
  local note="$REPO_DIR/$SLOT_CONFLICT_NOTE" id why files
  [ -f "$note" ] || return 0
  id="$(sed -n 's/^id=//p' "$note")"; why="$(sed -n 's/^why=//p' "$note")"; files="$(sed -n 's/^files=//p' "$note")"
  printf ' Merge repair: an earlier run already did work on task %s, but it could not be merged into %s (%s) because other runners changed the same files in the meantime. That work is back in this tree as uncommitted changes on top of the latest %s; see git diff and docs/RUNNER_PLAN.md for what it covered. Do not redo it. ' "$id" "$BASE_BRANCH" "$why" "$BASE_BRANCH"
  if [ -n "$files" ]; then
    printf 'These files contain git conflict markers (<<<<<<< HEAD is the current %s, >>>>>>> runner/conflict-... is the earlier run'"'"'s work): %s. Resolve every marker so both sides'"'"' changes survive (registries, settings, routes, translations and test lists usually need both entries), and leave no marker lines. ' "$BASE_BRANCH" "$files"
  else
    printf 'Fix the clash described above (for a duplicate migration number, renumber this task'"'"'s migration and its dependencies to follow the latest one in that app). '
  fi
  printf 'Then run the Check of what that work ticked, keep those checkboxes as they are, add one Log line saying the merge was repaired, and end with RESULT: %s done - merge repaired when %s is ticked and its Check passes, otherwise RESULT: %s incomplete - <what is left> (finish the rest of %s only if the merge repair left time).' "$id" "$id" "$id" "$id"
}

# Prints the first changed or new file in $1 that still holds a conflict marker line.
slot_markers_left() {
  local wt="$1" f
  while IFS= read -r f; do
    [ -f "$wt/$f" ] && grep -qE '^(<{7}|>{7})( |$)' "$wt/$f" 2>/dev/null && { echo "$f"; return 0; }
  done < <(git -C "$wt" diff HEAD --name-only 2>/dev/null; git -C "$wt" ls-files --others --exclude-standard 2>/dev/null)
  return 1
}

# Rebase slot $1's branch onto the base branch and fast-forward the main checkout to it.
# Returns 0 = integrated (or nothing to do), 1 = still pending (retry later), 2 = conflict (the work
# is re-applied in the slot for its next run to resolve, see slot_conflict_reapply).
slot_integrate() {
  local k="$1" wt br fd
  wt="$(slot_dir "$k")"; br="$(slot_branch "$k")"
  slot_ahead "$k" || return 0
  exec {fd}>"$MAIN_DIR/.agent/integrate.lock"
  flock "$fd"
  if [ "$(git -C "$MAIN_DIR" branch --show-current)" != "$BASE_BRANCH" ]; then
    log "integrate: slot $k waits: the main checkout is not on $BASE_BRANCH"; exec {fd}>&-; return 1
  fi
  local why=""
  if ! git -C "$wt" rebase -q "$BASE_BRANCH" >/dev/null 2>&1; then
    why="$(slot_rebase_autoresolve "$wt")"
    [ -z "$why" ] && log "integrate: slot $k conflict only in ${SLOT_BASE_WINS// /, }; kept the $BASE_BRANCH version"
  fi
  [ -z "$why" ] && why="$(slot_migration_clash "$wt")"
  if [ -n "$why" ]; then
    slot_conflict_reapply "$k" "$why"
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
