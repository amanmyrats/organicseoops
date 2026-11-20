## Goal
Runner slot 1, task C10.3 (scheduled delivery + AI summary). Split in docs/RUNNER_PLAN.md into C10.3a-e; do ONLY C10.3a (email delivery kernel, backend, no API) this run. End reply with `RESULT: C10.3a done - ... C10.3b-d open`.

## Done (verified)
- Read RUNNER_PLAN rules, `./backend-dev.sh status` (stack up), `quickmanage check` (clean).
- Wrote the C10.3 Contract + split (C10.3a-d checkboxes) into docs/RUNNER_PLAN.md (the C10.3 item). Nothing else changed yet; no code written.

## Half-done (exact state)
- Contract text still needs these advisor fixes: (1) PDF reason: jobs/renderer.py is a crawl-only Playwright HTML renderer, no PDF output -> reword and add a real unchecked `C10.3e PDF (optional)` checkbox; (2) recipient must pass `tenancy.email_feedback.is_email_suppressed` at approve and send (it only matches users' primary verified addresses; test with a suppressed member address); (3) email body: only numbers/dates/code labels from widget data, strings through `jobs.send_to.clean_text`, drop URL-like text; test hostile Search Console query never reaches body/subject; (4) explicit `acknowledge_external_delivery` flag + `AuditEvent` on approval (event type: reuse REPORT_SHARE_CREATED with details like live share, or check AuditEventType).

## Next step
Write jobs/report_delivery_models.py (ProjectReportEmailDelivery, pattern = jobs/send_to_models.py; plain-id retry_of unique), jobs/report_delivery.py (render, preview, queue_delivery, execute_delivery via django send_mail outside transaction, recover, close_organization_report_emails; pattern = jobs/send_to_delivery.py + summary_delivery.py), import in jobs/models.py (~line 2846), task `jobs.send_report_email` in jobs/tasks.py (next to send_to_webhook_task ~line 353), recovery key in jobs/recovery.py reconcile_diagnostic_jobs (~line 340), setting REPORT_EMAIL_DELIVERY_ENABLED (config/settings.py near line 769, also .env.example, compose.yaml, backend-dev.sh, deploy/README.md, deploy/checks/test_topology.py as WEEKLY_SUMMARY_DELIVERY_ENABLED is), wiring: tenancy/customer_inventory.py (`project__organization_id`), customer_export.py SCHEMAS digest + FIELD_TYPES (compute in container with `_reviewed_fields` formula), closure.py (~line 80: refuse while sending, drop queued), deletion.py (~line 256 in-flight gate). Migration via `./backend-dev.sh makemigrations` then `migrate`; chmod a+r new files. Tests jobs/test_report_delivery.py (names TBD), then run only them + wiring test `tenancy.test_customer_inventory.CustomerInventoryTests.test_every_current_model_has_one_checked_ownership_class`. Then tick C10.3a, Log line, IMPLEMENTATION_STATE Next tasks.

## Decisions
- Email only; approve exact sha256, sent once, unknown never auto-retried, re-send = attempt n+1; authority CREATE_EXTERNAL_SHARE + billable; setting off by default; <=50 deliveries/project/24h; approval <=5 min old at send.
- Don't write an INCOMPLETE Log line for a planned split.

## Changed files
- docs/RUNNER_PLAN.md

## Commands
- ./backend-dev.sh status ok; ./backend-dev.sh quickmanage check ok.

## Open questions / known failures
- none

## Session-only facts
- Slot 1 stack ports 18001/15433; today 2026-11-20.
