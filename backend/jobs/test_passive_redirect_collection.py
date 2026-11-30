import json
from datetime import timedelta
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import read_project_artifact
from tenancy.models import OrganizationTrial
from . import passive_header_collection as lifecycle
from . import passive_redirect_collection as collection
from . import test_passive_header_collection as fixtures
from .api import _job_payload
from .models import Artifact, JobRun, JobStep
from .services import queue_job
from .usage import UsageLimitError


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class PassiveRedirectCollectionTests(TransactionTestCase):
    verified = fixtures.PassiveHeaderCollectionTests.verified
    transport = fixtures.PassiveHeaderCollectionTests.transport
    WIRE = b"HTTP/1.1 302 Found\r\nLocation: http://private.invalid/?secret=value\r\nSet-Cookie: private=secret\r\n\r\nprivate body"

    def setUp(self):
        fixtures.PassiveHeaderCollectionTests.setUp(self)
        self.data = {"url": self.project.canonical_origin + "/public", "observations": ["response_location"], "collection_permission": True}

    def queue(self, key="redirect-request", **changes):
        with patch("jobs.tasks.execute_passive_redirect_collection_task.apply_async") as task:
            job = collection.queue_passive_redirect_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def read(self, job):
        return collection.read_passive_redirect_observation(project=self.project, actor=self.owner, job_id=job.pk)

    def test_genuine_original_source_transport_private_capture_once_usage_and_generic_metadata(self):
        job = self.queue()
        self.dispatch.assert_called_once_with(args=[job.pk], queue="audit", task_id=f"job-{job.pk}", retry=False)
        self.assertEqual((job.method_version, job.usage.provider, job.usage.reserved_units), (collection.METHOD, "passive_security", 1))
        self.assertEqual(self.queue().pk, job.pk); self.dispatch.assert_not_called()
        fetcher = self.transport(wire=self.WIRE); original_fetch = fetcher.fetch; captured = []
        def capture(*args, **kwargs):
            result = original_fetch(*args, **kwargs); captured.append(result); return result
        fetcher.fetch = capture
        with patch("socket.create_connection", side_effect=AssertionError("No actual egress")):
            self.assertTrue(collection.execute_passive_redirect_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); job.usage.refresh_from_db()
        self.assertEqual((job.status, job.usage.actual_units), ("succeeded", 1))
        result = self.read(job)["collection"]
        self.assertEqual(result["observed_at"], captured[0].redirect_observation["observed_at"])
        self.assertEqual(job.citations.get().observed_at.isoformat(timespec="microseconds"), result["observed_at"])
        location = result["evidence"]["response_location"]
        self.assertEqual((result["status"], location["target_scheme"], location["same_origin"]), (302, "http", False))
        self.assertEqual(job.citations.get().source_url, self.data["url"])
        content = read_project_artifact(project=self.project, key=job.artifacts.get().key)
        self.assertEqual(json.loads(content), result)
        for raw in (b"private", b"secret", b"source_digest", self.challenge.encode()): self.assertNotIn(raw, content)
        self.assertFalse(set(_job_payload(job, detailed=True)) & {"output", "steps", "citations", "artifacts"})
        self.assertFalse(collection.execute_passive_redirect_collection(job.pk, fetcher=fetcher))
        self.connection.request.assert_called_once()
        with self.assertRaises(PermissionDenied): lifecycle.read_passive_header_observation(project=self.project, actor=self.owner, job_id=job.pk)
        job.output = {}; self.assertRaises(ValidationError, job.save, update_fields=["output"])

    def test_named_permission_model_atomic_retry_schedule_and_expired_queue_denials(self):
        for data in ({**self.data, "collection_permission": 1}, {**self.data, "observations": ["response_headers"]},
            {**self.data, "observations": ["static_resource_references"]}, {**self.data, "url": "http://security.example.com/"}):
            with self.assertRaises(ValidationError): self.queue(data=data)
        with self.assertRaises(PermissionDenied): self.queue(actor=self.member)
        with self.assertRaises((ValidationError, PermissionDenied)):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot={}, idempotency_key="bad-config")
        job = self.queue(); fetcher = self.transport(wire=self.WIRE)
        with transaction.atomic(), self.assertRaises(ValidationError): collection.execute_passive_redirect_collection(job.pk, fetcher=fetcher)
        self.connection.request.assert_not_called(); self.assertFalse(job.steps.exists())
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, idempotency_key="retry", retry_of=job)
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner, handler=collection.HANDLER,
                method_version=collection.METHOD, input_snapshot=self.data, config_snapshot=job.config_snapshot, scheduled_for=timezone.now())
        with self.assertRaises(ValidationError): JobStep.objects.create(job=job, sequence=2, name=collection.STAGE, status="running", output={"method": collection.METHOD, "state": "attempted"})
        with self.assertRaises(ValidationError): Artifact.objects.create(job=job, project=self.project, key="private", content_type="text/html", size_bytes=1)
        trial = self.organization.trial
        OrganizationTrial.objects.filter(pk=trial.pk).update(started_at=timezone.now() - timedelta(days=31), ends_at=timezone.now() - timedelta(days=1))
        with self.assertRaises(UsageLimitError): self.queue("expired")
