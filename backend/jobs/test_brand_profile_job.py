from datetime import timedelta
from decimal import Decimal
import json
import os
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability
from providers.services import configure_model
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import update_project_configuration
from . import test_visibility_entities as entity_fixtures
from .brand_profile import build_evidence
from .brand_profile_job import (HANDLER, METHOD, STATE, brand_profile_proposals, execute_brand_profile_proposal,
                                queue_brand_profile_proposal, selection_snapshot)
from .models import AIUsageRecord, CrawlPageSnapshot, CrawlRun, JobRun, JobStatus, JobStep
from .recovery import reconcile_stuck_brand_profile_proposals
from .services import dispatch_pending, retry_job

TITLE = "Acme Plumbing | Emergency plumber in Leeds"
META = "We fix leaking pipes for homeowners across West Yorkshire."


def _openai(structured):
    payload = {"id": "resp_brand", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 80, "output_tokens": 55},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_brand", json.dumps(payload).encode()


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class BrandProfileProposalJobTests(TransactionTestCase):
    fixture_project = entity_fixtures.VisibilityEntityTests.fixture_project

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        entity_fixtures.fixture(self)
        self.url = self.project.canonical_origin + "/"
        self.crawl_job = self.crawl(self.project, self.owner, [("/", {"title": TITLE, "meta_description": META})])
        self.structured_model = configure_model(actor=self.operator, provider=self.provider, identifier="fixture-structured",
            name="Synthetic structured model", capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT],
            max_output_tokens=4096, enabled=True, capability_source="https://example.invalid/models",
            capabilities_verified_at=timezone.now(), pricing_source="https://example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.proposal_data = {"crawl_job_id": self.crawl_job.pk, "ai_processing_permission": True,
            "model_id": self.structured_model.pk, "account_id": self.account.pk, "max_output_tokens": 400, "max_cost_usd": "0.01"}

    @staticmethod
    def crawl(project, actor, pages, status=JobStatus.SUCCEEDED):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor, handler="crawl_site",
            input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
            pages_attempted=len(pages), pages_observed=len(pages), completed_at=timezone.now())
        for path, fields in pages:
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=project.canonical_origin + path,
                final_url=project.canonical_origin + path, **{"status_code": 200, **fields})
        return job

    def propose(self, key="brand-proposal-1", **changes):
        return queue_brand_profile_proposal(project=self.project, actor=self.owner,
            data={**self.proposal_data, **changes}, idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_brand_profile_proposal(job.pk))
        job.refresh_from_db()
        return job, transport

    def row(self, field, value, quote, url=None):
        return {"field": field, "value": value, "source_url": url or self.url, "quote": quote}

    def test_rows_are_verified_against_the_crawl_evidence_and_dropped_rows_are_counted(self):
        job = self.propose()
        self.assertEqual((job.handler, job.method_version, self.propose().pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError): self.propose("brand-proposal-parallel")  # one in flight per project
        with patch("jobs.tasks.execute_brand_profile_proposal_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, {"proposals": [
            self.row("brand_name", "Acme Plumbing", "Acme Plumbing | Emergency plumber"),
            self.row("location", "Leeds", "Emergency plumber in Leeds"),
            self.row("focus_topic", "Leak repair", "not on the page"),  # quote_not_found
            self.row("brand_name", "Zeta Ltd", "Acme Plumbing | Emergency plumber"),  # value_not_in_quote
            self.row("brand_name", "acme plumbing", "Acme Plumbing | Emergency plumber")]})  # duplicate
        sent = json.loads(transport.call_args.kwargs["body"])
        self.assertIn(TITLE, sent["input"])
        self.assertIn("untrusted data", sent["input"])
        self.assertNotIn("tools", sent)
        properties = sent["text"]["format"]["schema"]["properties"]["proposals"]["items"]["properties"]
        self.assertEqual(properties["source_url"]["enum"], [self.url])
        self.assertEqual(properties["field"]["enum"], ["brand_name", "location", "service_area", "focus_topic", "offer", "audience"])
        evidence = build_evidence(self.project, self.crawl_job.pk)
        self.assertEqual((job.status, job.output["state"], job.output["returned_rows"], job.usage.actual_units),
                         (JobStatus.SUCCEEDED, STATE, 5, 1))
        self.assertEqual((job.output["crawl_job_id"], job.output["evidence_digest"], job.output["evidence"]["pages"]),
                         (self.crawl_job.pk, evidence["digest"], 1))
        self.assertEqual(job.output["dropped"], {"quote_not_found": 1, "value_not_in_quote": 1, "duplicate": 1})
        self.assertEqual([(row["field"], row["value"]) for row in job.output["proposals"]],
                         [("brand_name", "Acme Plumbing"), ("location", "Leeds")])
        read = brand_profile_proposals(project=self.project, actor=self.owner)
        self.assertEqual((read["jobs"][0]["output"]["proposals"], read["jobs"][0]["crawl_job_id"]),
                         (job.output["proposals"], self.crawl_job.pk))
        self.assertEqual(read["fields"]["offer"], {"configuration_field": "offer", "kind": "text", "max_proposals": 3,
                                                   "value_must_appear_in_quote": False})
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 80, METHOD))
        self.assertFalse(execute_brand_profile_proposal(job.pk, request=lambda **_: self.fail("replay")))
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="brand-retry")
        # Zero verified rows is a success; any shape violation fails the whole output and keeps nothing.
        empty, _ = self.run_job(self.propose("brand-proposal-2"), {"proposals": []})
        self.assertEqual((empty.status, empty.output["proposals"], empty.output["returned_rows"]), (JobStatus.SUCCEEDED, [], 0))
        good = self.row("location", "Leeds", "Emergency plumber in Leeds")
        for structured, error in (({"proposals": [{**good, "source_url": "https://other.example.invalid/"}]}, "malformed_response"),
                                  ({"proposals": [{**good, "field": "mystery"}]}, "malformed_response"),
                                  ({"proposals": [good] * 101}, "proposal_output_invalid")):
            bad, _ = self.run_job(self.propose(f"brand-bad-{JobRun.objects.filter(handler=HANDLER).count()}"), structured)
            self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, error, {}))

    def test_selection_guards_stale_evidence_and_recovery(self):
        foreign_crawl = self.crawl(self.foreign_project, self.other, [("/", {"title": "Foreign Ltd"})])
        with self.assertRaises(PermissionDenied):  # a role check still reads as a role failure
            queue_brand_profile_proposal(project=self.foreign_project, actor=self.owner, data=self.proposal_data,
                                         idempotency_key="brand-role")
        other_job = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="diagnostic_probe", input_snapshot={"probe": 1}, config_snapshot={"probe": 1}, method_version="diagnostic-v1")
        failed = self.crawl(self.project, self.owner, [("/", {"title": TITLE})], status=JobStatus.FAILED)
        empty = self.crawl(self.project, self.owner, [("/", {})])
        for crawl_id in (foreign_crawl.pk, other_job.pk, failed.pk, empty.pk, 999999):
            with self.subTest(crawl=crawl_id), self.assertRaises(ValidationError):
                self.propose("brand-unusable", crawl_job_id=crawl_id)
        for changes in ({"ai_processing_permission": False}, {"model_id": self.model.pk},  # text-only model
                        {"max_output_tokens": 128}, {"max_output_tokens": 9000}, {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError): self.propose("brand-invalid", **changes)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # A worker lost after the attempt step: recovery fails it as unknown and never re-sends.
        stuck = self.propose("brand-stuck")
        self.assertEqual(stuck.config_snapshot, selection_snapshot(self.project, self.owner, self.proposal_data)[2])
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING)
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_brand_profile_proposals(), 1)
        stuck.refresh_from_db()
        self.assertEqual((stuck.status, stuck.error_category, stuck.output), (JobStatus.FAILED, "request_outcome_unknown", {}))
        # Changing a configured value changes what the proposals are compared with, so a queued one is cancelled unsent.
        job = self.propose()
        revision = ProjectConfiguration.objects.get(project=self.project).revision
        update_project_configuration(project=self.project, user=self.owner, expected_revision=revision,
                                     changes={"offer": "Boiler repair"})
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_brand_profile_proposal(job.pk, request=lambda **_: self.fail("stale values sent")))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        # The same holds when the crawl evidence changes under a queued proposal.
        changed = self.propose("brand-changed-evidence")
        CrawlPageSnapshot.objects.filter(crawl_run__job=self.crawl_job).update(title="Acme Boilers | Heating in Leeds")
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_brand_profile_proposal(changed.pk, request=lambda **_: self.fail("stale evidence sent")))
        changed.refresh_from_db()
        self.assertEqual((changed.status, changed.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))

    def test_api_viewer_reads_launcher_queues_and_outsider_foreign_crawl_hidden(self):
        path = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/brand-profile-proposals/"
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        body = {**self.proposal_data, "idempotency_key": "browser-brand-proposal-1"}
        response = browser.post(path, json.dumps(body), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertEqual([(row["status"], row["actor"], row["output"], row["crawl_job_id"]) for row in response.json()["jobs"]],
                         [(JobStatus.QUEUED, "you", None, self.crawl_job.pk)])
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-brand-proposal-2"}),
            content_type="application/json", **headers).status_code, 409)  # one in flight per project
        foreign_crawl = self.crawl(self.foreign_project, self.other, [("/", {"title": "Foreign Ltd"})])
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-brand-proposal-3",
            "crawl_job_id": foreign_crawl.pk}), content_type="application/json", **headers).status_code, 409)
        foreign_path = path.replace(f"/projects/{self.project.pk}/", f"/projects/{self.foreign_project.pk}/")
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual((viewed.status_code, viewed.json()["jobs"][0]["actor"]), (200, "another_member"))
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-brand-proposal-4"}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
