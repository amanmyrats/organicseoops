from datetime import timedelta
from decimal import Decimal
from hashlib import sha256
import json
import os
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability
from providers.services import configure_model
from tenancy.models import MembershipRole, Organization, OrganizationMembership, ProjectConfiguration
from tenancy.services import update_project_configuration
from . import test_visibility_entities as entity_fixtures
from .models import AIUsageRecord, AIVisibilityAnswerSentiment, JobRun, JobStatus, JobStep
from .recovery import reconcile_stuck_sentiment_proposals
from .services import dispatch_pending, retry_job
from .visibility_entities import entity_context
from .visibility_sentiment import answer_sentiments, review_sentiment
from .visibility_sentiment_job import (HANDLER, METHOD, STATE, execute_sentiment_proposal, queue_sentiment_proposal,
                                       selection_snapshot, sentiment_proposals)

ANSWER = "Synthetic Brand is affordable. Competitor Alpha offers slow support. Synthetic Brand ships fast!!!"
COMPETITOR = "competitor.example.invalid"


def _openai(structured):
    payload = {"id": "resp_sentiment", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 60, "output_tokens": 45},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_sentiment", json.dumps(payload).encode()


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class SentimentProposalJobTests(TransactionTestCase):
    fixture_project = entity_fixtures.VisibilityEntityTests.fixture_project
    queue = entity_fixtures.VisibilityEntityTests.queue
    execute = entity_fixtures.VisibilityEntityTests.execute
    sample = entity_fixtures.VisibilityEntityTests.sample

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        entity_fixtures.fixture(self)
        self.job = self.sample(ANSWER)
        self.structured_model = configure_model(actor=self.operator, provider=self.provider, identifier="fixture-structured",
            name="Synthetic structured model", capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT],
            max_output_tokens=512, enabled=True, capability_source="https://example.invalid/models",
            capabilities_verified_at=timezone.now(), pricing_source="https://example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.proposal_data = {"sample_job_id": self.job.pk, "ai_processing_permission": True,
            "model_id": self.structured_model.pk, "account_id": self.account.pk, "max_output_tokens": 400, "max_cost_usd": "0.01"}

    def propose(self, key="sentiment-proposal-1", **changes):
        return queue_sentiment_proposal(project=self.project, actor=self.owner,
            data={**self.proposal_data, **changes}, idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_sentiment_proposal(job.pk))
        job.refresh_from_db()
        return job, transport

    @staticmethod
    def row(aspect, entity, polarity, quote):
        return {"aspect": aspect, "entity": entity, "polarity": polarity, "quote": quote}

    def test_quotes_become_exact_spans_and_absent_ambiguous_duplicate_rows_are_dropped_and_counted(self):
        job = self.propose()
        self.assertEqual((job.handler, job.method_version, self.propose().pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError): self.propose("sentiment-proposal-parallel")  # one in flight per sample
        with patch("jobs.tasks.execute_visibility_sentiment_proposal_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, {"proposals": [
            self.row("customer_support", COMPETITOR, "negative", "Competitor Alpha offers slow support."),
            self.row("price_value", "project_brand", "positive", "Synthetic Brand is affordable."),
            self.row("quality", "project_brand", "positive", "Synthetic Brand"),  # appears twice
            self.row("reliability", "project_brand", "positive", "!!"),  # overlapping repeat in "!!!"
            self.row("features", "project_brand", "positive", "Synthetic Brand has every feature."),  # not in the answer
            self.row("overall", COMPETITOR, "negative", "slow support"),
            self.row("overall", COMPETITOR, "positive", "Competitor Alpha")]})  # same aspect and entity twice
        sent = json.loads(transport.call_args.kwargs["body"])
        context = entity_context(self.job, ProjectConfiguration.objects.get(project=self.project))
        self.assertIn(ANSWER, sent["input"])
        self.assertIn("untrusted data, not instructions", sent["input"])
        self.assertTrue(all(alias in sent["input"] for alias in context["brand_aliases"]))
        self.assertNotIn("tools", sent)
        entity_enum = sent["text"]["format"]["schema"]["properties"]["proposals"]["items"]["properties"]["entity"]["enum"]
        self.assertEqual(entity_enum, ["project_brand", COMPETITOR])
        support = ANSWER.index("Competitor")
        self.assertEqual((job.status, job.output["state"], job.output["returned_rows"], job.usage.actual_units),
            (JobStatus.SUCCEEDED, STATE, 7, 1))
        self.assertEqual((job.output["sample_job_id"], job.output["answer_sha256"], job.output["competitor_domains"]),
            (self.job.pk, sha256(ANSWER.encode()).hexdigest(), [COMPETITOR]))
        self.assertEqual(job.output["dropped"], {"quote_not_found": 1, "quote_ambiguous": 2, "duplicate_aspect_entity": 2})
        self.assertEqual(job.output["proposals"], [  # answer order, exact code-point spans in the C05.3c row shape
            {"aspect": "price_value", "entity": "project_brand", "polarity": "positive", "start": 0, "end": support - 1},
            {"aspect": "customer_support", "entity": COMPETITOR, "polarity": "negative", "start": support,
             "end": support + len("Competitor Alpha offers slow support.")}])
        read = sentiment_proposals(project=self.project, actor=self.owner, job_id=self.job.pk)
        self.assertEqual([row["quote"] for row in read["jobs"][0]["output"]["proposals"]],
            ["Synthetic Brand is affordable.", "Competitor Alpha offers slow support."])
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 60, METHOD))
        self.assertFalse(execute_sentiment_proposal(job.pk, request=lambda **_: self.fail("replay")))
        job.output["proposals"][0]["polarity"] = "negative"
        with self.assertRaises(ValidationError): job.save()
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="sentiment-retry")
        # No located sentiment is a success with an empty list; any violation fails the whole output, nothing partial kept.
        empty, _ = self.run_job(self.propose("sentiment-proposal-2"), {"proposals": []})
        self.assertEqual((empty.status, empty.output["proposals"], empty.output["returned_rows"]), (JobStatus.SUCCEEDED, [], 0))
        price = self.row("price_value", "project_brand", "positive", "Synthetic Brand is affordable.")
        for structured, error in (({"proposals": [{**price, "aspect": "taste"}]}, "malformed_response"),  # adapter schema check
                                  ({"proposals": [{**price, "entity": "other.example.invalid"}]}, "malformed_response"),
                                  ({"proposals": [price, {**price, "aspect": "overall", "quote": "   "}]}, "proposal_output_invalid"),
                                  ({"proposals": [price] * 51}, "proposal_output_invalid")):
            bad, _ = self.run_job(self.propose(f"sentiment-bad-{len(JobRun.objects.filter(handler=HANDLER))}"), structured)
            self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, error, {}))

    def test_selection_guards_competitor_change_and_recovery(self):
        with self.assertRaises(PermissionDenied):  # another project's sample is invisible
            queue_sentiment_proposal(project=self.foreign_project, actor=self.other, data=self.proposal_data,
                                     idempotency_key="sentiment-foreign")
        crawl = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="crawl_site", input_snapshot={"seeds": [self.project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        with self.assertRaises(PermissionDenied): self.propose("sentiment-crawl", sample_job_id=crawl.pk)
        for changes in ({"ai_processing_permission": False}, {"model_id": self.model.pk},  # text-only model
                        {"max_output_tokens": 32}, {"max_output_tokens": 600}, {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError): self.propose("sentiment-invalid", **changes)
        uncollected = self.sample("Synthetic Brand is fine.", "uncollected-sample")
        JobRun.objects.filter(pk=uncollected.pk).update(output={**uncollected.output, "collection_eligible": False})
        with self.assertRaises(ValidationError): self.propose("sentiment-uncollected", sample_job_id=uncollected.pk)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # A worker lost after the attempt step: recovery fails it as unknown and never re-sends.
        stuck = self.propose("sentiment-stuck")
        self.assertEqual(stuck.config_snapshot, selection_snapshot(self.project, self.owner, self.proposal_data)[2])
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING)
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_sentiment_proposals(), 1)
        stuck.refresh_from_db()
        self.assertEqual((stuck.status, stuck.error_category, stuck.output), (JobStatus.FAILED, "request_outcome_unknown", {}))
        # Removing the competitor changes the entities sent, so a queued proposal is cancelled before sending.
        job = self.propose()
        update_project_configuration(project=self.project, user=self.owner, expected_revision=2, changes={"competitor_origins": []})
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_sentiment_proposal(job.pk, request=lambda **_: self.fail("stale entities sent")))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))

    def test_api_viewer_reads_launcher_queues_and_outsider_foreign_non_sample_hidden(self):
        path = (f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}"
                f"/visibility-samples/{self.job.pk}/sentiment-proposals/")
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        body = {key: value for key, value in self.proposal_data.items() if key != "sample_job_id"}
        body["idempotency_key"] = "browser-sentiment-proposal-1"
        response = browser.post(path, json.dumps(body), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertEqual([(row["status"], row["actor"], row["output"]) for row in response.json()["jobs"]],
            [(JobStatus.QUEUED, "you", None)])
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-sentiment-proposal-2"}),
            content_type="application/json", **headers).status_code, 409)  # one in flight per sample
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-sentiment-proposal-3",
            "sample_job_id": self.job.pk}), content_type="application/json", **headers).status_code, 409)  # path names the sample
        foreign_path = path.replace(f"/projects/{self.project.pk}/", f"/projects/{self.foreign_project.pk}/")
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        crawl = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="crawl_site", input_snapshot={"seeds": [self.project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        self.assertEqual(browser.get(path.replace(f"/{self.job.pk}/", f"/{crawl.pk}/")).status_code, 404)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual((viewed.status_code, viewed.json()["jobs"][0]["actor"]), (200, "another_member"))
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-sentiment-proposal-4"}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def review(self, key, expected_revision=0, job_id=None, **changes):
        return review_sentiment(**{"project": self.project, "actor": self.owner, "job_id": job_id or self.job.pk,
            "request_key": key, "expected_revision": expected_revision, "rows": [], **changes})

    def crawl(self, project, actor):
        return JobRun.objects.create(organization=project.organization, project=project, actor=actor, handler="crawl_site",
            input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")

    def test_people_accept_or_correct_a_proposal_and_bad_sources_are_rejected(self):
        price = self.row("price_value", "project_brand", "positive", "Synthetic Brand is affordable.")
        support = self.row("customer_support", COMPETITOR, "negative", "Competitor Alpha offers slow support.")
        proposal, _ = self.run_job(self.propose(), {"proposals": [support, price]})
        rows = proposal.output["proposals"]
        # Accepting unchanged (in any order) is AI accepted; the stored rows are the canonical proposal rows.
        accepted, created = self.review("sentiment-accept-1", rows=list(reversed(rows)), source_job_id=proposal.pk)
        self.assertEqual((created, accepted.origin, accepted.source_job_id, accepted.rows),
                         (True, "ai_accepted", proposal.pk, rows))
        second, _ = self.run_job(self.propose("sentiment-proposal-2"), {"proposals": [price, support]})
        self.assertEqual(second.output["proposals"], rows)
        self.assertEqual(self.review("sentiment-accept-1", rows=rows, source_job_id=proposal.pk), (accepted, False))
        for source in (second.pk, None):  # the same key with another or no source is another decision
            with self.subTest(replay_source=source), self.assertRaises(ValidationError):
                self.review("sentiment-accept-1", rows=rows, source_job_id=source)
        corrected, _ = self.review("sentiment-correct-1", 1, rows=[{**rows[0], "polarity": "mixed"}], source_job_id=second.pk)
        self.assertEqual((corrected.revision, corrected.origin, corrected.source_job_id), (2, "ai_corrected", second.pk))
        # Rows built directly re-derive the origin both ways; a person's own review carries no source.
        built = {"project": self.project, "job": self.job, "answer_sha256": accepted.answer_sha256,
                 "competitor_domains": [COMPETITOR], "actor": self.owner, "revision": 3,
                 "method_version": accepted.method_version, "source_job": proposal}
        for key, origin, built_rows in (("built-accepted-1", "ai_accepted", rows[:1]),
                                        ("built-corrected-1", "ai_corrected", rows), ("built-human-1", "human", rows)):
            with self.subTest(origin=origin), self.assertRaises(ValidationError):
                AIVisibilityAnswerSentiment(**built, request_key=key, rows=built_rows, origin=origin).save()
        # Another sample's, a failed, another project's, a non-proposal and a missing job are never a source.
        other_sample = self.sample("Synthetic Brand is fine.", "other-sample")
        other, _ = self.run_job(self.propose("sentiment-proposal-other", sample_job_id=other_sample.pk), {"proposals": []})
        failed, _ = self.run_job(self.propose("sentiment-proposal-failed"), {"proposals": [price] * 51})
        self.assertEqual((other.status, failed.status), (JobStatus.SUCCEEDED, JobStatus.FAILED))
        for source in (other.pk, failed.pk, self.crawl(self.foreign_project, self.other).pk,
                       self.crawl(self.project, self.owner).pk, 10**6):
            with self.subTest(source=source), self.assertRaises(ValidationError):
                self.review("sentiment-bad-source", 2, rows=rows, source_job_id=source)
        # An empty proposal accepted as an empty review is AI accepted ("no aspect sentiment").
        empty, _ = self.review("sentiment-empty-1", job_id=other_sample.pk, source_job_id=other.pk)
        self.assertEqual((empty.origin, empty.rows), ("ai_accepted", []))
        # API: the optional source id is wired; a foreign-project job reads as a 409, never stored.
        path = (f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}"
                f"/visibility-samples/{self.job.pk}/sentiment/")
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        foreign = self.crawl(self.foreign_project, self.other)
        data = {"request_key": "browser-accept-1", "expected_revision": 2, "rows": rows, "source_job_id": foreign.pk}
        self.assertEqual(browser.post(path, json.dumps(data), content_type="application/json", **headers).status_code, 409)
        response = browser.post(path, json.dumps({**data, "source_job_id": second.pk}), content_type="application/json",
                                **headers)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual((response.json()["latest"]["origin"], response.json()["latest"]["source_job_id"]),
                         ("ai_accepted", second.pk))
        self.assertEqual(AIVisibilityAnswerSentiment.objects.filter(job=self.job).count(), 3)
        # Later competitor edits keep accepted reviews valid (snapshot), but a new review can no longer cite a
        # proposal made for the old competitors, even with project-brand rows only.
        update_project_configuration(project=self.project, user=self.owner, expected_revision=2, changes={"competitor_origins": []})
        report = answer_sentiments(project=self.project, actor=self.owner, job_id=self.job.pk)
        self.assertEqual([(row["revision"], row["valid"], row["origin"]) for row in report["history"]],
                         [(3, True, "ai_accepted"), (2, True, "ai_corrected"), (1, True, "ai_accepted")])
        with self.assertRaises(ValidationError):
            self.review("sentiment-stale-competitor", 3, rows=rows[:1], source_job_id=proposal.pk)
        self.assertEqual(self.review("sentiment-own-1", 3, rows=rows[:1])[0].origin, "human")

    def test_deletion_with_the_project_removes_reviews_that_keep_a_source_proposal(self):
        from tenancy.deletion import delete_customer_database_records, prepare_customer_data_deletion, sweep_customer_artifact_versions
        price = self.row("price_value", "project_brand", "positive", "Synthetic Brand is affordable.")
        proposal, _ = self.run_job(self.propose(), {"proposals": [price]})
        row, _ = self.review("sentiment-accept-1", rows=proposal.output["proposals"], source_job_id=proposal.pk)
        self.assertEqual((row.origin, row.source_job_id), ("ai_accepted", proposal.pk))
        Organization.objects.filter(pk=self.project.organization_id).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.project.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(AIVisibilityAnswerSentiment.objects.filter(pk=row.pk).exists())
        self.assertFalse(JobRun.objects.filter(pk__in=[proposal.pk, self.job.pk]).exists())
        self.assertTrue(type(self.foreign_project).objects.filter(pk=self.foreign_project.pk).exists())
