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
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from . import test_visibility_prompts as prompt_fixtures
from .models import AIUsageRecord, AIVisibilityPromptClassification, JobRun, JobStatus, JobStep
from .recovery import reconcile_stuck_classification_proposals
from .services import dispatch_pending, retry_job
from .test_visibility_collection import fixture
from .visibility_classification import METHOD as CLASSIFICATION_METHOD, classify_prompt, prompt_classifications, prompt_digest
from .visibility_classification_job import (HANDLER, METHOD, STATE, classification_proposals,
                                            execute_classification_proposal, queue_classification_proposal)
from .visibility_prompts import review_prompt_set


def _openai(structured):
    payload = {"id": "resp_class", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 40, "output_tokens": 30},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_class", json.dumps(payload).encode()


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ClassificationProposalJobTests(TransactionTestCase):
    fixture_project = prompt_fixtures.VisibilityPromptTests.fixture_project

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        fixture(self)
        self.structured_model = configure_model(actor=self.operator, provider=self.provider, identifier="fixture-structured",
            name="Synthetic structured model", capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT],
            max_output_tokens=512, enabled=True, capability_source="https://example.invalid/models",
            capabilities_verified_at=timezone.now(), pricing_source="https://example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.proposal_data = {"prompt_set_id": self.prompt_set.pk, "ai_processing_permission": True,
            "model_id": self.structured_model.pk, "account_id": self.account.pk, "max_output_tokens": 200, "max_cost_usd": "0.01"}

    def queue(self, key="proposal-request-1", **changes):
        return queue_classification_proposal(project=self.project, actor=self.owner,
            data={**self.proposal_data, **changes}, idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_classification_proposal(job.pk))
        job.refresh_from_db()
        return job, transport

    def test_prompt_text_only_request_stores_unverified_proposals_usage_and_no_replay(self):
        job = self.queue()
        self.assertEqual((job.handler, job.method_version, self.queue().pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError): self.queue("proposal-parallel")  # one in flight per prompt set
        with patch("jobs.tasks.execute_visibility_classification_proposal_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, {"proposals": [
            {"prompt_key": "branded-service", "intent": "navigational", "funnel_stage": "decision"},
            {"prompt_key": "neutral-service", "intent": "commercial", "funnel_stage": "consideration"}]})
        sent = json.loads(transport.call_args.kwargs["body"])
        schema = sent["text"]["format"]["schema"]["properties"]["proposals"]["items"]["properties"]
        self.assertEqual(schema["prompt_key"]["enum"], ["neutral-service", "branded-service"])
        self.assertTrue(all(prompt["text"] in sent["input"] for prompt in self.prompts))
        self.assertIn("untrusted data, not instructions", sent["input"])
        self.assertNotIn("Market:", sent["input"])  # prompt keys and texts only, no project context
        self.assertNotIn("tools", sent)
        self.assertEqual((job.status, job.output["state"], job.output["revision"], job.usage.actual_units),
            (JobStatus.SUCCEEDED, STATE, 1, 1))
        self.assertEqual(job.output["proposals"], [  # prompt-set order, bound to the exact text digests
            {"prompt_key": "neutral-service", "prompt_sha256": prompt_digest(self.prompts[0]["text"]),
             "intent": "commercial", "funnel_stage": "consideration"},
            {"prompt_key": "branded-service", "prompt_sha256": prompt_digest(self.prompts[1]["text"]),
             "intent": "navigational", "funnel_stage": "decision"}])
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 40, METHOD))
        self.assertFalse(execute_classification_proposal(job.pk, request=lambda **_: self.fail("replay")))
        job.output["proposals"][0]["intent"] = "local"
        with self.assertRaises(ValidationError): job.save()
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="proposal-retry")
        # Duplicate or missing keys fail the whole proposal; nothing partial is kept.
        bad, _ = self.run_job(self.queue("proposal-request-2"), {"proposals": [
            {"prompt_key": "neutral-service", "intent": "commercial", "funnel_stage": "decision"},
            {"prompt_key": "neutral-service", "intent": "local", "funnel_stage": "awareness"}]})
        self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, "proposal_output_invalid", {}))
        self.assertEqual(AIUsageRecord.objects.get(job=bad).status, "completed")

    def test_selection_guards_stale_revision_and_recovery(self):
        foreign = review_prompt_set(project=self.foreign_project, actor=self.other, **{**self.data,
            "prompts": [{**row, "intent_review_id": self.foreign_mapping.pk} for row in self.prompts]})
        with self.assertRaises(PermissionDenied): self.queue(prompt_set_id=foreign.pk)
        for changes in ({"ai_processing_permission": False}, {"model_id": self.model.pk},  # text-only model lacks structured output
                        {"max_output_tokens": 32}, {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError): self.queue("proposal-invalid", **changes)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        job = self.queue()
        review_prompt_set(project=self.project, actor=self.owner, **{**self.data, "request_key": "prompt-review-2",
            "set_id": self.prompt_set.set_id, "expected_revision": 1, "label": "Human revised label"})
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_classification_proposal(job.pk, request=lambda **_: self.fail("stale revision sent")))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        with self.assertRaises(ValidationError): self.queue("proposal-old-revision")  # older revision is never proposed
        # A worker lost after the attempt step: recovery fails it as unknown, never re-sends.
        stuck = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler=HANDLER, method_version=METHOD, input_snapshot=job.input_snapshot, config_snapshot=job.config_snapshot)
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING, updated_at=timezone.now() - timedelta(seconds=120))
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_classification_proposals(), 1)
        stuck.refresh_from_db()
        self.assertEqual(stuck.status, JobStatus.CANCELLED)  # the prompt set changed meanwhile; still never re-sent

    def test_api_viewer_reads_launcher_queues_foreign_and_outsider_hidden(self):
        path = (f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}"
                f"/visibility-prompts/{self.prompt_set.set_id}/classification-proposals/")
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        body = {**self.proposal_data, "idempotency_key": "browser-proposal-1"}
        response = browser.post(path, json.dumps(body), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        listed = response.json()["jobs"]
        self.assertEqual([(row["status"], row["actor"], row["revision"], row["output"]) for row in listed],
            [(JobStatus.QUEUED, "you", 1, None)])
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-proposal-2"}),
            content_type="application/json", **headers).status_code, 409)
        foreign_set = review_prompt_set(project=self.foreign_project, actor=self.other,
            **{**self.data, "request_key": "foreign-prompt-review", "prompts": [{**self.prompts[0], "intent_review_id": self.foreign_mapping.pk}]})
        foreign_path = path.replace(str(self.prompt_set.set_id), str(foreign_set.set_id))
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-proposal-3", "prompt_set_id": foreign_set.pk}),
            content_type="application/json", **headers).status_code, 409)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual((viewed.status_code, viewed.json()["jobs"][0]["actor"]), (200, "another_member"))
        self.assertEqual(browser.post(path, json.dumps({**body, "idempotency_key": "browser-proposal-4"}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
        self.assertEqual(len(classification_proposals(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id)["jobs"]), 1)

    PROPOSED = {"proposals": [{"prompt_key": "branded-service", "intent": "navigational", "funnel_stage": "decision"},
                              {"prompt_key": "neutral-service", "intent": "commercial", "funnel_stage": "consideration"}]}

    def accept(self, key, job_id, expected_revision=0, prompt_key="neutral-service", intent="commercial",
               funnel_stage="consideration"):
        return classify_prompt(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id, request_key=key,
            prompt_key=prompt_key, expected_revision=expected_revision, intent=intent, funnel_stage=funnel_stage,
            source_job_id=job_id)

    def test_accept_and_correct_derive_origin_and_bind_the_exact_revision(self):
        job, _ = self.run_job(self.queue(), self.PROPOSED)
        accepted, created = self.accept("accept-neutral-1", job.pk)
        self.assertTrue(created)
        self.assertEqual((accepted.origin, accepted.source_job_id, accepted.revision), ("ai_accepted", job.pk, 1))
        self.assertEqual(self.accept("accept-neutral-1", job.pk), (accepted, False))
        with self.assertRaises(ValidationError): self.accept("accept-neutral-1", None)  # same key, no source job
        other_job, _ = self.run_job(self.queue("proposal-request-2"), self.PROPOSED)
        self.assertEqual(other_job.status, JobStatus.SUCCEEDED)
        with self.assertRaises(ValidationError): self.accept("accept-neutral-1", other_job.pk)  # same key, other source job
        corrected, _ = self.accept("accept-neutral-2", job.pk, expected_revision=1, intent="informational", funnel_stage="awareness")
        self.assertEqual((corrected.origin, corrected.source_job_id, corrected.revision), ("ai_corrected", job.pk, 2))
        latest = prompt_classifications(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id)["prompts"][0]["latest"]
        self.assertEqual((latest["origin"], latest["source_job_id"]), ("ai_corrected", job.pk))
        # Rows built directly must carry the origin the proposal implies, and an AI origin needs its proposal job.
        for origin, intent, source in (("ai_accepted", "local", job), ("ai_corrected", "navigational", job),
                                       ("ai_accepted", "navigational", None), ("human", "navigational", job)):
            row = AIVisibilityPromptClassification(project=self.project, prompt_set=self.prompt_set, set_id=self.prompt_set.set_id,
                prompt_key="branded-service", prompt_sha256=prompt_digest(self.prompts[1]["text"]), actor=self.owner,
                request_key=f"direct-{origin}-{intent}", revision=1, method_version=CLASSIFICATION_METHOD, intent=intent,
                funnel_stage="decision", origin=origin, source_job=source)
            with self.subTest(origin=origin, intent=intent, source=source), self.assertRaises(ValidationError): row.save()
        # A failed proposal, another project's copy of a real one, another prompt set's proposal and an unknown id are rejected.
        failed, _ = self.run_job(self.queue("proposal-request-3"), {"proposals": self.PROPOSED["proposals"][:1]})
        self.assertEqual((failed.status, failed.error_category), (JobStatus.FAILED, "proposal_output_invalid"))
        foreign = JobRun.objects.create(organization=self.foreign_project.organization, project=self.foreign_project,
            actor=self.other, handler=HANDLER, method_version=METHOD, input_snapshot=job.input_snapshot, config_snapshot=job.config_snapshot)
        JobRun.objects.filter(pk=foreign.pk).update(status=JobStatus.SUCCEEDED, output=job.output)
        second_set = review_prompt_set(project=self.project, actor=self.owner, **{**self.data, "request_key": "prompt-review-other"})
        second_job, _ = self.run_job(self.queue("proposal-request-4", prompt_set_id=second_set.pk), self.PROPOSED)
        self.assertEqual(second_job.status, JobStatus.SUCCEEDED)
        for source in (failed.pk, foreign.pk, second_job.pk, 999999):
            with self.subTest(source=source), self.assertRaises(ValidationError):
                self.accept("accept-branded-x", source, prompt_key="branded-service", intent="navigational", funnel_stage="decision")
        # D435: a proposal binds its exact prompt-set revision, so even a label-only revision makes it unacceptable.
        review_prompt_set(project=self.project, actor=self.owner, **{**self.data, "request_key": "prompt-review-2",
            "set_id": self.prompt_set.set_id, "expected_revision": 1, "label": "Human revised label"})
        with self.assertRaises(ValidationError):
            self.accept("accept-branded-1", job.pk, prompt_key="branded-service", intent="navigational", funnel_stage="decision")
        self.assertFalse(AIVisibilityPromptClassification.objects.filter(prompt_key="branded-service").exists())

    def test_api_accept_and_deletion_with_the_project(self):
        from tenancy.deletion import delete_customer_database_records, prepare_customer_data_deletion, sweep_customer_artifact_versions
        job, _ = self.run_job(self.queue(), self.PROPOSED)
        path = (f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}"
                f"/visibility-prompts/{self.prompt_set.set_id}/classifications/")
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        body = {"request_key": "browser-accept-1", "prompt_key": "branded-service", "expected_revision": 0,
                "intent": "navigational", "funnel_stage": "decision", "source_job_id": job.pk, "origin": "human"}
        self.assertEqual(browser.post(path, json.dumps(body), content_type="application/json", **headers).status_code, 409)  # origin is never client-sent
        del body["origin"]
        response = browser.post(path, json.dumps(body), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 201, response.content)
        latest = response.json()["prompts"][1]["latest"]
        self.assertEqual((latest["origin"], latest["source_job_id"]), ("ai_accepted", job.pk))
        row = AIVisibilityPromptClassification.objects.get(source_job=job)
        Organization.objects.filter(pk=self.project.organization_id).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.project.organization))
        delete_customer_database_records(run=run)  # PROTECT source_job: the row is deleted before its proposal job
        self.assertFalse(AIVisibilityPromptClassification.objects.filter(pk=row.pk).exists())
        self.assertFalse(JobRun.objects.filter(pk=job.pk).exists())
