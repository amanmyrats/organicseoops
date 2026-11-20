## Goal
Runner task C10.4b (create-a-document form, report builder UI). Dispatcher assigned C10.4; do only C10.4b. Final reply ends with `RESULT: C10.4b done - ...` (C10.4 stays open, C10.4c-f).

## Done (verified)
- `./backend-dev.sh quickmanage check` clean at start.
- Created `frontend/src/app/workspace/report-document-create.ts` + `.spec.ts` (19 tests); mounted in `report-builder.ts` (`onCreated` puts doc first and opens it); `AccountApi.createProjectReportDocument` added; `report-builder.spec.ts` extended (9 tests).
- `npx ng test --watch=false --include .../report-document-create.spec.ts --include .../report-builder.spec.ts`: 27 OK; builder spec alone 9 OK; `npm --prefix frontend run build` pass.
- RUNNER_PLAN.md: C10.4b ticked with Done/Check/Hand-off lines and a Log line; IMPLEMENTATION_STATE.md Next tasks updated.

## Half-done (exact state): advisor-required fixes in report-document-create.ts (NOT yet applied)
1. 404 text must say: source unavailable OR has no stored data yet (no rank observations / no samples for prompt set / no daily GSC totals); choose another or collect data first. 409 text must say: title, widgets not matching template, compare-to not an earlier comparable snapshot of same target, or report too large. Update EN/TR dictionary + spec strings.
2. While loading, kindStates is {} so state()='empty' shows false "No stored source..." text. Render form/widgets fieldset only when !loading(); add spec assertion with a pending promise that the text is absent while loading.
3. Site health compare-to: also require option.day <= current.day (add `day` to SourceOption; readers set it: site health crawl_completed_at slice(0,10); backlinks created_at day).
4. Success text must not promise open: e.g. "Report document created; it is first in the list." (EN/TR, spec).
5. Read `.agents/rules/saas-product-experience.md` (only grep'd so far) and check form against it.
Then: rerun only report-document-create.spec.ts, build once more, fix plan Check line (27 OK = 19+8, then builder alone 9 OK; add rerun + build to Log line).

## Next step
Apply the fixes above, rerun spec + build, correct RUNNER_PLAN Check/Log text, final RESULT line.

## Decisions
- Any member may create (VIEW_PROJECT), no UI role gating. Rank overview source = project id, always offered.
- A11y audit and light/dark/380px not run (record in Log).

## Changed files
frontend/src/app/account/account-api.ts, workspace/report-builder.ts, report-builder.spec.ts, report-document-create.ts, report-document-create.spec.ts, docs/RUNNER_PLAN.md, docs/IMPLEMENTATION_STATE.md.

## Commands
- `npx --prefix frontend ng test --watch=false --include src/app/workspace/report-document-create.spec.ts` (last: pass before fixes)
- `npm --prefix frontend run build` (pass, 300 kB budget warning pre-existing)

## Open questions / known failures
None known beyond the fixes above.

## Session-only facts
Slot 1 worktree; never commit/push; one plain command per Bash call.
