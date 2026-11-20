## Goal
Unattended runner, slot 1, task C10.4 (Report builder UI) from docs/RUNNER_PLAN.md. Do only C10.4; end with `RESULT: <id> <state> - <reason>`.

## Done (verified)
- C10.4 split into C10.4a-f with a Contract in docs/RUNNER_PLAN.md; C10.4a ticked.
- C10.4a (read-only report documents UI): `./backend-dev.sh quickmanage check` clean at start; specs report-document-view (7 OK), report-builder (8 OK), workspace-shell OK, project-dashboard (6 OK); `npm --prefix frontend run build` pass (existing 300 kB initial-bundle warning).
- Applied the advisor's review: unbranded header fixed (band + white text only when branded; accent only as a rule), explicit key order, no dropped columns, base/target worded previous/current, nested lists as row groups, visible "not shown" note, workspace-sections registration.
- Log line and IMPLEMENTATION_STATE "Latest (slot 1)" updated with the final counts.

## Half-done (exact state)
Nothing. Only the final reply remains.

## Next step
Give the final answer ending with: `RESULT: C10.4a done - read-only report documents UI (route, list, viewer) with specs and build passing; C10.4 stays open (C10.4b-f)`.
The runner's next task is C10.4b (create a document form).

## Decisions
- D435: C10.4 split into six parts because the backend has six areas.
- Stored text keys (key, hostname, label, property, model names) are never reworded.

## Changed files
frontend/src/app/account/account-api.ts; workspace/{report-builder,report-document-view}.ts + specs; workspace.routes.ts; workspace-sections.ts; project-dashboard.ts; docs/RUNNER_PLAN.md; docs/IMPLEMENTATION_STATE.md

## Commands
npx --prefix frontend ng test --watch=false --include <spec> (OK); npm --prefix frontend run build (pass).

## Open questions / known failures
Not run: a11y audit, light/dark and 380 px visual check. Rank overview and backlink widgets have no own fixture. Do not commit .remember/.

## Session-only facts
None.
