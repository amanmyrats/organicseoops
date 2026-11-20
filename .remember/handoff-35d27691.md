# Handoff: runner slot1, task C10.4f (schedules + pending approvals UI)

Unattended runner session; do only C10.4f; never commit. End reply with `RESULT: C10.4f done - ...`.

DONE: `frontend/src/app/workspace/report-schedules.ts` + spec, mounted in `report-builder.ts`, 5 AccountApi methods, builder spec mock. `npm --prefix frontend exec -- ng test --watch=false --include src/app/workspace/report-schedules.spec.ts --include src/app/workspace/report-builder.spec.ts` 28 OK; build pass. RUNNER_PLAN ticked C10.4f + C10.4, Done note, Log line (2026-11-21 01:10); IMPLEMENTATION_STATE updated.

IN PROGRESS (advisor review fixes): 1) move preview block inside its pending `<li>` (flex-basis 100%); 2) status paragraph inside open preview, else above "Schedules" heading; 3) focus to confirm on Dismiss and back on Cancel (copy report-summaries.ts); optional: show run sources in preview; wording: 409 "already decided" -> "no longer waiting (approved, dismissed or replaced by a newer occurrence)" EN+TR; singular "1 missed occurrence was not made up"; docs: grep `- \[ \] \*\*C10\.` to name open CI-10 tasks; reword "documents usually outside list" in Done note. Then rerun only report-schedules.spec.ts, build once, append to Log line.
