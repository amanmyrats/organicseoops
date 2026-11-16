# Continue OrganicSEOOps

Short procedure (D453, current phase D465). Earlier versions are preserved in [docs/CONTINUE_ARCHIVE_2026-10-21.md](docs/CONTINUE_ARCHIVE_2026-10-21.md). The D459 test plan is complete; agent-authored Turkish needs no human review (D458).

1. **Reconcile once.**
   - Read `AGENTS.md`, the **Next tasks** in `docs/IMPLEMENTATION_STATE.md`, and [docs/RUNNER_PLAN.md](docs/RUNNER_PLAN.md).
   - Check `git status`, running checks (`./backend-dev.sh status`, existing test processes) and the plan's **Log** for `INCOMPLETE` work.
   - Never start a duplicate of a running check, or blindly repeat an operation whose outcome is unknown.
2. **Follow the plan's Runner rules.**
   - Pick the first open task whose **Needs** are ticked and that isn't listed under **Blocked**.
   - Build it with tests, run its Check, then tick it and add a Log line.
3. **Record briefly.**
   - Plan Log line: command, pass/fail counts, changed paths.
   - One or two lines in **Next tasks**.
   - Tick the `TODO.md` CI row when the item's last task is done.
   - Don't commit unless the user asks.
4. **Unattended runner sessions** (started by `scripts/agent-runner.sh`) stop after one task. Interactive sessions may continue with the next task.
5. **Live work** stays in `TODO.md` → Live Verification (D455): real providers, payments, mail or deployment. Never fake it.
