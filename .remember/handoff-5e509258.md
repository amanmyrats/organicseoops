# Handoff 5e509258 (runner slot 1, task C13.2 → doing C13.2b2)

- Task: C13.2b2 cluster review draft job (docs/RUNNER_PLAN.md ~line 868). Tree check clean, stack up.
- Plan: new `backend/jobs/keyword_cluster_review_job.py` cloned from `report_summary_job.py`; HANDLER `draft_keyword_cluster_review`, METHOD `keyword-cluster-review-draft-v1`.
  Authority LAUNCH_JOB + `require_billable_access` (UsageLimitError→PermissionDenied) before replay lookup; in-flight/open-slot keyed on project+cluster_id+language; config holds sources digest; prompt = json sources + untrusted line + language; `keyword` plain string in schema (not enum); job output ids/digests/dropped only; `_finish` calls `record_review(sources=...)`, ValidationError → `review_output_invalid`.
- Wiring spots: services.py (validate wrapper ~115, HANDLERS ~259, METHOD_VERSIONS ~307, _usage_request ai ~364, queue_job guard ~461, dispatch denial ~553, task branch ~680, execute ~829, retry refusal ~963), tasks.py ~220, settings.py ~809, models.py 142 & 357, ai_usage.py 25, staff_ai_usage_investigation.py 29, api.py 102, recovery.py (new reconcile + dict ~372), customer_export.py ~250 scope.
- Test: new `backend/jobs/test_keyword_cluster_review_job.py`, fixtures from test_keyword_cluster_review/test_keyword_clusters + provider setup from test_report_summary_job. chmod a+r new files.
- Finish: makemigrations --check, named tests, wiring test, quickmanage check, tick C13.2b2 only, Log line, IMPLEMENTATION_STATE Next tasks.
