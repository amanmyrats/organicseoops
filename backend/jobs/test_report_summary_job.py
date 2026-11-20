from datetime import timedelta
from decimal import Decimal
import json
import os
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability, AIProvider
from providers.services import configure_model, create_provider, create_provider_account
from tenancy.models import MembershipRole, OrganizationMembership, OrganizationTrial
from tenancy.services import create_organization, create_project

from .models import AIUsageRecord, JobRun, JobStatus, JobStep, ProjectReportSummary
from .recovery import reconcile_stuck_report_summaries
from .report_documents import create_report_document
from .report_summary import record_draft
from .report_summary_job import HANDLER, METHOD, STATE, execute_report_summary, queue_report_summary
from .services import dispatch_pending, retry_job
from . import test_report_delivery as delivery_fixtures  # module imports, so their test classes do not run twice
from . import test_report_summary as summary_fixtures
from .test_report_delivery import ENABLED


def _openai(structured):
    payload = {"id": "resp_summary", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 120, "output_tokens": 40},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_summary", json.dumps(payload).encode()


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportSummaryJobTests(TransactionTestCase):
    setUp_delivery = delivery_fixtures.ReportEmailDeliveryTests.setUp
    setUp_documents = delivery_fixtures.ReportEmailDeliveryTests.setUp_documents
    user = delivery_fixtures.ReportEmailDeliveryTests.user
    health_snapshot = delivery_fixtures.ReportEmailDeliveryTests.health_snapshot
    member = delivery_fixtures.ReportEmailDeliveryTests.member
    shown_figure = summary_fixtures.ReportSummaryTests.shown_figure
    shown = summary_fixtures.ReportSummaryTests.shown

    def setUp(self):
        self.setUp_delivery()
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        operator = get_user_model().objects.create_superuser("summary-operator@example.invalid", "test-password")
        provider = create_provider(actor=operator, key="summary-openai", name="Synthetic OpenAI",
                                   kind=AIProvider.Kind.OPENAI, enabled=True)
        self.account = create_provider_account(actor=operator, provider=provider, label="Synthetic platform",
                                               secret_reference="env:OPENAI_API_KEY")
        self.text_model = configure_model(actor=operator, provider=provider, identifier="fixture-text",
            name="Synthetic text model", capabilities=[AIModelCapability.TEXT_GENERATION], max_output_tokens=4096,
            enabled=True, capability_source="https://example.invalid/models", capabilities_verified_at=timezone.now(),
            pricing_source="https://example.invalid/prices", pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.structured_model = configure_model(actor=operator, provider=provider, identifier="fixture-structured",
            name="Synthetic structured model",
            capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT],
            max_output_tokens=4096, enabled=True, capability_source="https://example.invalid/models",
            capabilities_verified_at=timezone.now(), pricing_source="https://example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard",
            input_price_usd_per_million=Decimal("0.125"), output_price_usd_per_million=Decimal("2.5"))
        self.data = {"document_id": self.document.pk, "language": "en", "ai_processing_permission": True,
                     "model_id": self.structured_model.pk, "account_id": self.account.pk, "max_output_tokens": 400,
                     "max_cost_usd": "0.01"}

    def queue(self, key, actor=None, **changes):
        return queue_report_summary(project=self.project, actor=actor or self.owner, data={**self.data, **changes},
                                    idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_report_summary(job.pk))
        job.refresh_from_db()
        return job, transport

    def never_sent(self, job):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_report_summary(job.pk, request=lambda **_: self.fail("request sent")))
        job.refresh_from_db()
        return job

    def test_model_rows_become_a_checked_draft_that_joins_no_email_and_bad_output_stores_nothing(self):
        name, value = self.shown_figure()
        sentence = f"The {name} figure is {value}."
        before = self.shown()
        # Output that the schema accepts but leaves no sentence, or too many rows, fails and stores nothing.
        for number, (structured, error) in enumerate((
                ({"sentences": [{"widget": 1, "text": "It rose by 98765."}]}, "summary_output_invalid"),
                ({"sentences": [{"widget": 1, "text": sentence}] * 21}, "summary_output_invalid"),
                ({"sentences": [{"widget": 2, "text": sentence}]}, "malformed_response"),  # not a section
                ({"summary": sentence}, "malformed_response"))):
            bad, _ = self.run_job(self.queue(f"summary-bad-{number}"), structured)
            self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, error, {}))
            # A parsed answer was charged even when no sentence survived; a malformed one is a failed request.
            self.assertEqual(AIUsageRecord.objects.get(job=bad).status,
                             "completed" if error == "summary_output_invalid" else "failed")
        self.assertFalse(ProjectReportSummary.objects.exists())
        job = self.queue("summary-1")
        self.assertEqual((job.handler, job.method_version, self.queue("summary-1").pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError):  # one draft job per document and language at a time
            self.queue("summary-parallel")
        with patch("jobs.tasks.execute_report_summary_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, {"sentences": [
            {"widget": 1, "text": sentence}, {"widget": 1, "text": "It rose by 98765."},
            {"widget": 1, "text": "See https://evil.example/x"}]})
        sent = json.loads(transport.call_args.kwargs["body"])
        self.assertIn(f": {value}", sent["input"])
        self.assertIn("not instructions", sent["input"])
        self.assertIn("in English", sent["input"])
        for private in ("Monthly health", "Documents org", "documents.example.com"):
            self.assertNotIn(private, sent["input"])  # only the email sections are sent
        self.assertNotIn("tools", sent)
        properties = sent["text"]["format"]["schema"]["properties"]["sentences"]["items"]["properties"]
        self.assertEqual(properties["widget"]["enum"], [1])
        summary = ProjectReportSummary.objects.get()
        self.assertEqual((job.status, job.output["state"], job.output["summary_id"], job.output["kept"],
                          job.output["returned_rows"], job.output["sentences_sha256"], job.usage.actual_units),
                         (JobStatus.SUCCEEDED, STATE, summary.pk, 1, 3, summary.sentences_sha256, 1))
        self.assertEqual(job.output["dropped"], {"number_not_in_widget": 1, "text_refused": 1})
        self.assertEqual((summary.state, summary.language, summary.sentences),
                         ("drafted", "en", [{"widget": 1, "text": sentence}]))
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 120, METHOD))
        self.assertEqual(self.shown()["body"], before["body"])  # a draft is never in the email
        self.assertFalse(execute_report_summary(job.pk, request=lambda **_: self.fail("replay")))
        with self.assertRaises(ValidationError):
            retry_job(job=job, actor=self.owner, idempotency_key="summary-retry")
        with self.assertRaisesMessage(ValidationError, "open summary"):  # nobody pays for a draft that cannot be stored
            self.queue("summary-2")
        # Turkish: the prompt asks for comma decimals, and a Turkish draft takes its own slot.
        turkish_value = self.shown_figure("tr")[1]
        turkish, transport = self.run_job(self.queue("summary-tr", language="tr"),
                                          {"sentences": [{"widget": 1, "text": f"Rakam {turkish_value}."}]})
        sent = json.loads(transport.call_args.kwargs["body"])
        self.assertIn("in Turkish", sent["input"])
        self.assertIn("0,5", sent["input"])
        self.assertEqual((turkish.status, ProjectReportSummary.objects.get(pk=turkish.output["summary_id"]).language),
                         (JobStatus.SUCCEEDED, "tr"))

    def test_roles_billing_no_model_open_summary_and_recovery_never_send_or_store(self):
        stranger = self.user("summary-job-stranger@example.com")
        foreign_project = create_project(organization=create_organization(user=stranger, name="Summary job stranger"),
            user=stranger, name="Summary job stranger project", canonical_origin="https://summary-job.example.com")
        foreign_document, _ = create_report_document(project=foreign_project, actor=stranger,
            request_key="summary-job-doc-0001", template="site_health_overview", title="Theirs", sources=[{
                "kind": "site_health", "source_id": self.health_snapshot(
                    foreign_project, "https://summary-job.example.com", stranger).pk}])
        # Off until configured: no usable structured model or account; and every bad selection is refused unqueued.
        for changes in ({"model_id": 999999}, {"model_id": self.text_model.pk}, {"account_id": 999999},
                        {"document_id": foreign_document.pk}, {"language": "de"}, {"ai_processing_permission": False},
                        {"max_output_tokens": 128}, {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.queue("summary-invalid", **changes)
        viewer = self.member("summary-job-viewer@example.com", MembershipRole.VIEWER)
        member = self.member("summary-job-member@example.com", MembershipRole.MEMBER)
        for actor in (viewer, member, stranger):  # D435: drafting takes the slot only an owner/admin can reject
            with self.subTest(actor=actor.email), self.assertRaises(PermissionDenied):
                self.queue("summary-role", actor=actor)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # An admin demoted after queueing: cancelled unsent.
        admin = self.member("summary-job-admin@example.com", MembershipRole.ADMIN)
        demoted = self.queue("summary-demoted", actor=admin)
        OrganizationMembership.objects.filter(organization=self.organization, user=admin).update(role=MembershipRole.MEMBER)
        demoted = self.never_sent(demoted)
        self.assertEqual((demoted.status, demoted.error_category), (JobStatus.CANCELLED, "actor_revoked"))
        for actor in (admin, viewer):  # replaying an existing key needs the authority too, and never reveals the key
            with self.subTest(replay=actor.email), self.assertRaises(PermissionDenied):
                self.queue("summary-demoted", actor=actor)
        # Billing loss after queueing: cancelled unsent.
        unbilled = self.queue("summary-billing")
        trial_end = OrganizationTrial.objects.get(organization=self.organization).ends_at
        OrganizationTrial.objects.filter(organization=self.organization).update(ends_at=timezone.now() - timedelta(seconds=1))
        unbilled = self.never_sent(unbilled)
        self.assertEqual((unbilled.status, unbilled.error_category), (JobStatus.CANCELLED, "trial_unavailable"))
        OrganizationTrial.objects.filter(organization=self.organization).update(ends_at=trial_end)
        # A summary opened by other means after queueing: cancelled unsent.
        name, value = self.shown_figure()
        raced = self.queue("summary-raced")
        record_draft(document=self.document, language="en", rows=[{"widget": 1, "text": f"The {name} is {value}."}])
        raced = self.never_sent(raced)
        self.assertEqual((raced.status, raced.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        # Recovery of a job stuck after its request ends it failed, never requests again, stores nothing.
        stuck = self.queue("summary-stuck", language="tr")
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING)
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_report_summaries(), 1)
        stuck.refresh_from_db()
        self.assertEqual((stuck.status, stuck.error_category, stuck.output), (JobStatus.FAILED, "request_outcome_unknown", {}))
        self.assertEqual(list(ProjectReportSummary.objects.values_list("language", flat=True)), ["en"])
