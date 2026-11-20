from datetime import date, timedelta
from decimal import Decimal
import json
import os
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability
from providers.services import configure_model
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import update_project_configuration
from . import test_visibility_entities as entity_fixtures
from .competitor_check_job import (HANDLER, METHOD, STATE, build_evidence, competitor_checks, execute_competitor_check,
                                   queue_competitor_check, selection_snapshot, validate_verdicts)
from .models import AIUsageRecord, JobRun, JobStatus, JobStep, RankObservation, TrackedKeyword
from .recovery import reconcile_stuck_competitor_checks
from .services import dispatch_pending, retry_job

DOMAINS = ["rival.example", "other.example", "third.example"]


def _openai(structured):
    payload = {"id": "resp_check", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 90, "output_tokens": 60},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_check", json.dumps(payload).encode()


def verdict(domain, kind="same_business", type_="direct_competitor", reason="Appears for the tracked keywords."):
    return {"domain": domain, "verdict": kind, "type": type_, "reason": reason}


class VerdictValidationTests(SimpleTestCase):
    def test_rows_are_kept_in_sent_order_and_every_drop_reason_is_counted(self):
        sent = ["a.example", "b.example", "c.example", "d.example"]
        rows = [verdict("b.example", "different_business", "publisher"), verdict("a.example"),
                verdict("a.example"),  # duplicate
                verdict("zzz.example"),  # unknown_domain
                verdict("c.example", "same_business", "publisher"),  # inconsistent
                verdict("c.example", "different_business", "direct_competitor"),  # inconsistent
                verdict("d.example", reason="line one\nline two"),  # invalid_reason
                verdict("d.example", reason="x" * 201),  # invalid_reason
                {**verdict("d.example"), "extra": 1}, "text", {**verdict("d.example"), "verdict": "maybe"},  # invalid_row
                {**verdict("d.example"), "reason": 5}]  # invalid_row
        kept, dropped, missing = validate_verdicts(rows, sent)
        self.assertEqual([row["domain"] for row in kept], ["a.example", "b.example"])
        self.assertEqual(dropped, {"duplicate": 1, "unknown_domain": 1, "inconsistent": 2, "invalid_reason": 2, "invalid_row": 4})
        self.assertEqual(missing, ["c.example", "d.example"])
        # `unclear` may carry any type; the reason is trimmed.
        kept, dropped, missing = validate_verdicts([verdict("a.example", "unclear", "marketplace_or_directory", "  Not shown.  ")], sent)
        self.assertEqual((kept[0]["reason"], kept[0]["type"], dropped, len(missing)), ("Not shown.", "marketplace_or_directory", {}, 3))


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class CompetitorCheckJobTests(TransactionTestCase):
    fixture_project = entity_fixtures.VisibilityEntityTests.fixture_project

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        entity_fixtures.fixture(self)
        self.jobs = 0
        self.structured_model = configure_model(actor=self.operator, provider=self.provider, identifier="fixture-structured",
            name="Synthetic structured model", capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT],
            max_output_tokens=4096, enabled=True, capability_source="https://example.invalid/models",
            capabilities_verified_at=timezone.now(), pricing_source="https://example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.check_data = {"ai_processing_permission": True, "model_id": self.structured_model.pk,
                           "account_id": self.account.pk, "max_output_tokens": 400, "max_cost_usd": "0.01"}

    def observe(self, project, user, text, sites):
        self.jobs += 1
        item = TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", created_by=user)
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
            handler="rank_metrics_fixture", method_version="fixture", input_snapshot={"query": text},
            idempotency_key=f"check-fixture-{self.jobs}")
        RankObservation.objects.create(project=project, keyword=item, job=job, method_version="rank-observation-v1",
            period_start=date(2026, 11, 9), observed_at=timezone.now() - timedelta(days=1), origin=project.canonical_origin,
            competitors=[{"rank_group": rank, "rank_absolute": rank, "url": f"https://{site}/", "domain": site}
                         for rank, site in enumerate(sites, start=1)], ai_overview="absent")

    def candidates(self):
        self.observe(self.project, self.owner, "shoes", DOMAINS)
        self.observe(self.project, self.owner, "boots", DOMAINS)
        self.observe(self.project, self.owner, "sandals", ["rival.example"])

    def profile(self, **changes):
        revision = ProjectConfiguration.objects.get(project=self.project).revision
        update_project_configuration(project=self.project, user=self.owner, expected_revision=revision,
                                     changes=changes or {"offer": "Handmade leather shoes"})

    def check(self, key="check-1", **changes):
        return queue_competitor_check(project=self.project, actor=self.owner,
                                      data={**self.check_data, **changes}, idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_competitor_check(job.pk))
        job.refresh_from_db()
        return job, transport

    def test_verdicts_are_verified_dropped_rows_counted_and_zero_rows_succeed(self):
        self.candidates()
        self.profile()
        job = self.check()
        self.assertEqual((job.handler, job.method_version, self.check().pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError): self.check("check-parallel")  # one in flight per project
        with patch("jobs.tasks.execute_competitor_check_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, {"verdicts": [
            verdict("rival.example"),
            verdict("other.example", "same_business", "publisher"),  # inconsistent
            verdict("rival.example", reason="again"),  # duplicate
            verdict("third.example", reason="")]})  # invalid_reason
        sent = json.loads(transport.call_args.kwargs["body"])
        self.assertIn("rival.example", sent["input"])
        self.assertIn("Handmade leather shoes", sent["input"])
        self.assertIn("untrusted data", sent["input"])
        self.assertNotIn("tools", sent)
        properties = sent["text"]["format"]["schema"]["properties"]["verdicts"]["items"]["properties"]
        self.assertEqual(set(properties["domain"]["enum"]), set(DOMAINS))
        evidence = build_evidence(self.project)
        self.assertEqual((job.status, job.output["state"], job.output["returned_rows"], job.usage.actual_units),
                         (JobStatus.SUCCEEDED, STATE, 4, 1))
        self.assertEqual((job.output["evidence_digest"], job.output["domains"]), (evidence["digest"], evidence["domains"]))
        self.assertEqual(job.output["dropped"], {"inconsistent": 1, "duplicate": 1, "invalid_reason": 1})
        self.assertEqual([row["domain"] for row in job.output["verdicts"]], ["rival.example"])
        self.assertEqual(sorted(job.output["not_returned"]), ["other.example", "third.example"])
        read = competitor_checks(project=self.project, actor=self.owner)
        self.assertEqual((read["jobs"][0]["output"]["verdicts"], read["current"]["evidence_digest"],
                          read["current"]["profile_configured"]), (job.output["verdicts"], evidence["digest"], True))
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 90, METHOD))
        self.assertFalse(execute_competitor_check(job.pk, request=lambda **_: self.fail("replay")))
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="check-retry")
        empty, _ = self.run_job(self.check("check-2"), {"verdicts": []})
        self.assertEqual((empty.status, empty.output["verdicts"], empty.output["returned_rows"]), (JobStatus.SUCCEEDED, [], 0))
        self.assertEqual(sorted(empty.output["not_returned"]), sorted(DOMAINS))
        for structured, error in (({"verdicts": [verdict("x.example")]}, "malformed_response"),
                                  ({"verdicts": [{**verdict("rival.example"), "type": "mystery"}]}, "malformed_response"),
                                  ({"verdicts": [verdict("rival.example")] * 41}, "proposal_output_invalid")):
            bad, _ = self.run_job(self.check(f"check-bad-{JobRun.objects.filter(handler=HANDLER).count()}"), structured)
            self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, error, {}))

    def test_selection_guards_stale_candidates_and_recovery(self):
        with self.assertRaises(ValidationError): self.check("check-no-candidates")
        self.candidates()
        self.profile(offer="", audience="", seed_topics=[])
        with self.assertRaises(ValidationError): self.check("check-no-profile")  # nothing to compare with
        self.profile()
        with self.assertRaises(PermissionDenied):
            queue_competitor_check(project=self.foreign_project, actor=self.owner, data=self.check_data, idempotency_key="check-role")
        for changes in ({"ai_processing_permission": False}, {"model_id": self.model.pk},  # text-only model
                        {"max_output_tokens": 128}, {"max_output_tokens": 5000}, {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError): self.check("check-invalid", **changes)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        stuck = self.check("check-stuck")
        self.assertEqual(stuck.config_snapshot, selection_snapshot(self.project, self.owner, self.check_data)[2])
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING)
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_competitor_checks(), 1)
        stuck.refresh_from_db()
        self.assertEqual((stuck.status, stuck.error_category, stuck.output), (JobStatus.FAILED, "request_outcome_unknown", {}))
        # A new sample changes the candidate list (and its digest), so the queued check is cancelled unsent.
        job = self.check()
        self.observe(self.project, self.owner, "caps", ["rival.example", "other.example"])
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_competitor_check(job.pk, request=lambda **_: self.fail("stale candidates sent")))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        # The same holds when a configured profile value changes after queueing.
        changed = self.check("check-changed-profile")
        self.profile(offer="Boiler repair")
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_competitor_check(changed.pk, request=lambda **_: self.fail("stale profile sent")))
        changed.refresh_from_db()
        self.assertEqual((changed.status, changed.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))

    def test_api_viewer_reads_launcher_queues_and_outsider_foreign_project_hidden(self):
        self.candidates()
        self.profile()
        path = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/competitor-checks/"
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        body = {**self.check_data, "idempotency_key": "browser-check-1"}
        response = browser.post(path, json.dumps(body), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        data = response.json()
        self.assertEqual([(row["status"], row["actor"], row["output"]) for row in data["jobs"]], [(JobStatus.QUEUED, "you", None)])
        self.assertEqual(data["jobs"][0]["evidence_digest"], data["current"]["evidence_digest"])
        self.assertEqual(data["current"]["domains"], DOMAINS[:1] + sorted(DOMAINS[1:]))
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-check-2"}),
            content_type="application/json", **headers).status_code, 409)  # one in flight per project
        foreign_path = path.replace(f"/projects/{self.project.pk}/", f"/projects/{self.foreign_project.pk}/")
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual((viewed.status_code, viewed.json()["jobs"][0]["actor"]), (200, "another_member"))
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-check-3"}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
