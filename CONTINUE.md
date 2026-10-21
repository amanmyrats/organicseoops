# Continue OrganicSEOOps Implementation

Short procedure (D453). The previous full version, including the suspended D428 validation sequence, is preserved in [docs/CONTINUE_ARCHIVE_2026-10-21.md](docs/CONTINUE_ARCHIVE_2026-10-21.md).

**Testing is off (D437).** Do not run, add or maintain tests, builds, type/lint checks, scans or runtime validation until the user explicitly asks. Record new code as implemented but untested.

1. **Reconcile once.** Read `AGENTS.md` and the **Next tasks** list in `docs/IMPLEMENTATION_STATE.md`. Check `git status` and the recorded partial edits; finish or safely hand off interrupted work before starting something new. Never blindly repeat an operation whose outcome is unknown.
2. **Pick the first dependency-ready task** from Next tasks. Read only that card's contract and dependencies in `docs/IMPLEMENTATION_TASKS.md`, plus the relevant plan section. Check what code already exists before writing; don't rebuild completed work. No new cards, suffixes or unplanned features.
3. **Implement** the smallest complete source/API/worker/UI/configuration change. Keep tenant isolation, authorization, validation, human approval and external-operation limits. Real provider/payment/deployment/customer operations stay unauthorized; build their configurable local parts without credentials.
4. **Record briefly** in the checkpoint: changed paths, what remains, untested status, blockers. Update Next tasks (keep about three entries) and the ledger/TODO row only when a card starts or finishes.
5. **Commit** locally on `autocode-wip` (see AGENTS.md Git), then continue with the next task. A finished card is not a stopping point.

**Gates:** a missing credential, legal fact or human approval blocks only its dependent step. Record it with its owner and move on to other local work.

**Exhaustion:** only when no dependency-ready planned implementation remains, update the checkpoint and run `~/.local/bin/organicseoops-autocode --pause 'specific reason'`. Context/tool limits or an interruption need a normal handoff, not a pause.
