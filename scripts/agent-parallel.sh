#!/usr/bin/env bash
# Cron entry for parallel runs (2026-11-20). Keeps up to N slots busy, N from .agent/parallel
# (scripts/agent-cron.sh parallel N). Each slot is a git worktree in .agent/slots/slotN on branch
# runner/slotN, and its run is scripts/agent-runner.sh with SLOT=N; see scripts/runner-slots.sh
# for claims, integration and parking.
# Each call, per slot: skip it while its runner runs; bring finished work to the base branch; reset
# an idle, clean slot to the base branch; start its runner. Slots above N only finish the task they
# hold. Starts are spread out by STAGGER_SEC so checks don't all start at once.
# Environment for the runs (RUN_MODEL, USAGE_LIMIT_7D, ...) is passed through from the cron line.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAIN_DIR="$(dirname "$SCRIPT_DIR")"
STATE="$MAIN_DIR/.agent"
STAGGER_SEC="${STAGGER_SEC:-45}"
MAX_SLOTS=8
NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$STATE/logs"
log() { echo "$(date '+%F %T') dispatch: $*" >> "$STATE/runner.log"; [ "${DRY_RUN:-0}" = 1 ] && echo "$*"; return 0; }

# SETUP_ONLY=1 creates and syncs the slots without starting runs (works while paused).
SETUP_ONLY="${SETUP_ONLY:-0}"
[ -f "$STATE/PAUSE" ] && [ "$SETUP_ONLY" != 1 ] && exit 0
exec 9>"$STATE/dispatch.lock"
flock -n 9 || exit 0

N="$(tr -dc '0-9' < "$STATE/parallel" 2>/dev/null)"; N="${N:-1}"
[ "$N" -gt "$MAX_SLOTS" ] && N="$MAX_SLOTS"
BASE_BRANCH="$(git -C "$MAIN_DIR" branch --show-current)"
if [ -z "$BASE_BRANCH" ]; then log "skip: the main checkout has no branch checked out"; exit 0; fi
export MAIN_DIR BASE_BRANCH
source "$SCRIPT_DIR/runner-slots.sh"

# ---- project-specific slot setup -------------------------------------------------------------
# Git-ignored things a worktree needs from the main checkout, linked (not copied).
SLOT_LINKS=(backend/.env backend/.env.prod backend/.venv)
# Packages that get their own node_modules (npm ci) in every slot.
slot_npm_dirs() { local d; for d in frontend frontend/a11y; do [ -f "$1/$d/package-lock.json" ] && echo "$d"; done; }
# Each slot runs its own Docker stack (backend-dev.sh: project organicseoops-slotN, port 18000+N)
# on the shared images; a new stack starts with an empty database, so migrate it first.
slot_setup_hook() { ( cd "$1" && ./backend-dev.sh migrate && ./backend-dev.sh up ); }
slot_sync_hook() {  # $1 = slot dir, $2 = N, $3 = old HEAD
  ( cd "$1" || exit 1
    ./backend-dev.sh up || exit 1
    if ! git diff --quiet "$3" HEAD -- 'backend/*/migrations/'; then ./backend-dev.sh migrate; fi
    # runserver reloads the API; Celery workers keep old code until recreated.
    if ! git diff --quiet "$3" HEAD -- backend/; then ./backend-dev.sh restart-workers; fi )
}
# -----------------------------------------------------------------------------------------------

npm_ci() {  # npm_ci <slot dir> <package dir> <log>
  ( cd "$1/$2" && npm ci --prefer-offline --no-audit --no-fund ) >> "$3" 2>&1
}

slot_create() {
  local k="$1" wt br p exclude slog
  wt="$(slot_dir "$k")"; br="$(slot_branch "$k")"; slog="$STATE/logs/slot$k-setup.log"
  log "slot $k: creating worktree ${wt#"$MAIN_DIR"/} on $br from $BASE_BRANCH"
  if ! git -C "$MAIN_DIR" worktree add -q -B "$br" "$wt" "$BASE_BRANCH" >> "$slog" 2>&1; then
    log "slot $k: git worktree add failed (see ${slog#"$MAIN_DIR"/})"; return 1
  fi
  mkdir -p "$wt/.agent/logs"
  exclude="$(git -C "$MAIN_DIR" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
  for p in "${SLOT_LINKS[@]}"; do
    [ -e "$MAIN_DIR/$p" ] && [ ! -e "$wt/$p" ] && ln -s "$MAIN_DIR/$p" "$wt/$p"
    # A symlink doesn't match a "dir/" ignore pattern: keep it out of commits explicitly.
    grep -qxF "/$p" "$exclude" 2>/dev/null || echo "/$p" >> "$exclude"
  done
  for p in $(slot_npm_dirs "$wt"); do
    npm_ci "$wt" "$p" "$slog" || { log "slot $k: npm ci in $p failed (see ${slog#"$MAIN_DIR"/})"; return 1; }
  done
  slot_setup_hook "$wt" "$k" >> "$slog" 2>&1 || { log "slot $k: setup hook failed (see ${slog#"$MAIN_DIR"/})"; return 1; }
  touch "$wt/.agent/ready"
  log "slot $k: ready"
}

slot_sync() {  # reset an idle, clean slot to the base branch
  local k="$1" wt old p
  wt="$(slot_dir "$k")"
  old="$(git -C "$wt" rev-parse HEAD)"
  [ "$old" = "$(git -C "$MAIN_DIR" rev-parse "$BASE_BRANCH")" ] && return 0
  git -C "$wt" reset -q --hard "$BASE_BRANCH" || return 1
  for p in $(slot_npm_dirs "$wt"); do
    git -C "$wt" diff --quiet "$old" HEAD -- "$p/package-lock.json" && [ -d "$wt/$p/node_modules" ] && continue
    npm_ci "$wt" "$p" "$STATE/logs/slot$k-setup.log" || log "slot $k: npm ci in $p failed after sync"
  done
  slot_sync_hook "$wt" "$k" "$old" >> "$STATE/logs/slot$k-setup.log" 2>&1
  return 0
}

highest=$N
for d in "$SLOTS_DIR"/slot*; do
  [ -d "$d" ] || continue
  k="${d##*slot}"; [[ "$k" =~ ^[0-9]+$ ]] && [ "$k" -gt "$highest" ] && highest="$k"
done

# At most N runs at once (2026-11-21): slots above N that still hold unfinished work (lowered N)
# finish it one after another, and no slot starts a new task while such work waits.
running=0; held=0
for k in $(seq 1 "$highest"); do
  if slot_running "$k"; then running=$((running + 1))
  elif [ -n "$(slot_claim_of "$k")" ] && ! slot_clean "$(slot_dir "$k")"; then held=$((held + 1)); fi
done
[ "$N" -le 1 ] && export SLOT_SOLO_5H=9   # one run at a time: the 80% "slot 1 only" gate does not apply
started=0
for k in $(seq 1 "$highest"); do
  wt="$(slot_dir "$k")"
  drain=0; [ "$k" -gt "$N" ] && drain=1
  if [ ! -f "$wt/.agent/ready" ]; then
    [ "$drain" = 1 ] && continue
    if [ -d "$wt" ]; then
      log "slot $k: unfinished setup; removing it to start over"
      git -C "$MAIN_DIR" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
      git -C "$MAIN_DIR" worktree prune
    fi
    [ "${DRY_RUN:-0}" = 1 ] && { echo "would create slot $k"; continue; }
    slot_create "$k" || continue
  fi
  slot_running "$k" && continue
  [ -f "$wt/.agent/PAUSE" ] && continue
  if slot_ahead "$k"; then
    slot_integrate "$k"; rc=$?
    [ "$rc" = 1 ] && continue            # still pending: don't start new work on top of it
    [ "$rc" = 0 ] && slot_clean "$wt" && slot_release "$k"
  fi
  claim="$(slot_claim_of "$k")"
  if slot_clean "$wt"; then
    [ -n "$claim" ] && { slot_release "$k"; claim=""; }
    [ "$drain" = 1 ] && continue
    slot_sync "$k" || { log "slot $k: reset to $BASE_BRANCH failed"; continue; }
  fi
  [ "$SETUP_ONLY" = 1 ] && continue
  [ $((running + started)) -ge "$N" ] && continue
  [ -z "$claim" ] && [ "$held" -gt 0 ] && continue   # finish the held work first
  [ "${DRY_RUN:-0}" = 1 ] && { echo "would start slot $k (claim: ${claim:-none}, drain $drain)"; started=$((started + 1)); continue; }
  [ "$started" -gt 0 ] && sleep "$STAGGER_SEC"
  SLOT="$k" DRAIN="$drain" setsid bash "$wt/scripts/agent-runner.sh" </dev/null >/dev/null 2>&1 9>&- &
  started=$((started + 1))
done
exit 0
