from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.adapters import ProviderResponse
from tenancy.models import OrganizationMembership
from . import competitor_headings_synthesis_job as synthesis, competitor_synthesis_job as original
from . import test_competitor_headings_synthesis_selection as fixtures
from .models import JobRun
from .services import queue_job


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorHeadingsSynthesisJobTests(TransactionTestCase):
    setUp = fixtures.CompetitorHeadingsSynthesisSelectionTests.setUp
    queue = fixtures.CompetitorHeadingsSynthesisSelectionTests.queue
    transport = fixtures.CompetitorHeadingsSynthesisSelectionTests.transport
    collected = fixtures.CompetitorHeadingsSynthesisSelectionTests.collected
    input_data = fixtures.CompetitorHeadingsSynthesisSelectionTests.input_data

    def pair(self):
        return self.collected("original-before"), self.collected("original-after", b"<h2>Second</h2><h2>Second</h2>")

    def queue_synthesis(self, before, after, key="synthesis-request", **changes):
        with patch("jobs.tasks.execute_competitor_headings_synthesis_task.apply_async") as task:
            job = synthesis.queue_competitor_headings_synthesis(project=self.project, actor=self.admin,
                data=self.input_data(before, after, **changes), idempotency_key=key)
        self.dispatch = task
        return job

    def response(self):
        return ProviderResponse(text="Untrusted raw answer excluded", structured={"interpretations": [{
            "text": "The current original retained heading says Second; verify this interpretation before acting.",
            "reference": "current_heading_0", "quote": "Second"}]}, citations=(), request_id="fixture-request",
            response_id="fixture-response", input_tokens=40, output_tokens=20)

    def request(self, **kwargs):
        self.assertFalse(connection.in_atomic_block)
        job = JobRun.objects.get(handler=synthesis.HANDLER, status="running")
        self.assertEqual(job.steps.get().output, {"method": synthesis.METHOD, "state": "attempted"})
        self.assertEqual(job.ai_usage_record.status, "attempted")
        self.assertEqual(kwargs["output_schema"], synthesis.synthesis.OUTPUT_SCHEMA)
        self.assertIs(kwargs["web_search"], False)
        self.assertEqual(kwargs["timeout"], 30)
        self.assertIn("untrusted source data", kwargs["prompt"])
        kwargs["checkpoint"]()
        return self.response()

    def read(self, job, actor=None):
        return synthesis.read_competitor_headings_synthesis(project=self.project, actor=actor or self.owner, job_id=job.pk)

    def test_manual_manager_queue_no_retry_schedule_and_final_private_byte_readback(self):
        before, after = self.pair()
        data = self.input_data(before, after)
        with self.assertRaises(PermissionDenied):
            synthesis.queue_competitor_headings_synthesis(project=self.project, actor=self.foreign, data=data, idempotency_key="foreign")
        OrganizationMembership.objects.filter(pk=self.membership.pk).update(role="member")
        with self.assertRaises(PermissionDenied): self.queue_synthesis(before, after)
        OrganizationMembership.objects.filter(pk=self.membership.pk).update(role="admin")
        with self.assertRaises((PermissionDenied, ValidationError)):
            queue_job(project=self.project, actor=self.admin, handler=synthesis.HANDLER, input_snapshot=data,
                config_snapshot={}, idempotency_key="missing-config")
        job = self.queue_synthesis(before, after)
        for extra in ({"retry_of": job}, {"scheduled_for": timezone.now()}):
            with self.assertRaises(ValidationError):
                queue_job(project=self.project, actor=self.admin, handler=synthesis.HANDLER, input_snapshot=data,
                    config_snapshot=job.config_snapshot, idempotency_key="forbidden", **extra)
        with patch.object(original, "read_project_artifact", return_value=b'{}'):
            synthesis.execute_competitor_headings_synthesis(job.pk, request=self.request)
        job.refresh_from_db(); self.assertEqual(job.status, "failed")
        self.assertFalse(job.artifacts.exists()); self.assertFalse(job.output)
        self.assertEqual(job.usage.actual_units, 1)
