import http.client
import io
import json
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import read_project_artifact
from . import passive_header_collection as lifecycle
from . import passive_resource_collection as collection
from . import test_passive_header_collection as fixtures
from .api import _job_payload
from .crawling import CrawlScope, SafeFetcher
from .models import Artifact, JobStep
from .services import queue_job


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class PassiveResourceCollectionTests(TransactionTestCase):
    verified = fixtures.PassiveHeaderCollectionTests.verified

    def setUp(self):
        fixtures.PassiveHeaderCollectionTests.setUp(self)
        self.data = {"url": self.project.canonical_origin + "/public", "observations": ["static_resource_references"],
                     "collection_permission": True}

    def queue(self, key="resource-request", **changes):
        with patch("jobs.tasks.execute_passive_resource_collection_task.apply_async") as task:
            job = collection.queue_passive_resource_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def transport(self, *, body=None, fields=None, on_dns=None, on_connect=None, on_body=None):
        body = b'<img src="http://private.invalid/?secret=value"><script src="https://private.invalid/"></script>' if body is None else body
        fields = fields if fields is not None else f"Content-Length: {len(body)}\r\nContent-Type: text/html; charset=utf-8\r\n".encode()
        sock = Mock(); sock.makefile.return_value = io.BytesIO(b"HTTP/1.1 200 OK\r\n" + fields + b"\r\n" + body)
        response = http.client.HTTPResponse(sock); response.begin(); self.addCleanup(response.close)
        original = response.read1
        response.read1 = lambda amount: (on_body() if on_body else None, original(amount))[1]
        self.connection = Mock()
        self.connection.getresponse.return_value = response
        self.connection.connect.side_effect = on_connect
        def resolver(*args):
            if on_dns: on_dns()
            return ["93.184.216.34"]
        return SafeFetcher(CrawlScope(frozenset({urlsplit(self.data["url"]).hostname})), resolver=resolver,
            connection_factory=lambda *args: self.connection)

    def read(self, job):
        return collection.read_passive_resource_observation(project=self.project, actor=self.owner, job_id=job.pk)

    def test_genuine_original_source_private_date_usage_once_only_and_generic_metadata(self):
        job = self.queue()
        self.dispatch.assert_called_once_with(args=[job.pk], queue="audit", task_id=f"job-{job.pk}", retry=False)
        self.assertEqual((job.method_version, job.usage.provider, job.usage.reserved_units), (collection.METHOD, "passive_security", 1))
        self.assertEqual(self.queue().pk, job.pk); self.dispatch.assert_not_called()
        fetcher = self.transport()
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collection.execute_passive_resource_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); job.usage.refresh_from_db()
        self.assertEqual((job.status, job.usage.actual_units), ("succeeded", 1))
        result = self.read(job)["collection"]
        self.assertEqual(result["observed_at"], result["evidence"]["observed_at"])
        self.assertEqual(job.citations.get().observed_at.isoformat(timespec="microseconds"), result["observed_at"])
        self.assertEqual(job.citations.get().source_url, self.data["url"])
        self.assertEqual(result["evidence"]["resource_references"]["counts"]["http_absolute"], 1)
        artifact = job.artifacts.get(); content = read_project_artifact(project=self.project, key=artifact.key)
        self.assertEqual(json.loads(content), result); self.assertNotIn(b"private", content); self.assertNotIn(b"secret", content)
        self.assertFalse(set(_job_payload(job, detailed=True)) & {"output", "steps", "citations", "artifacts"})
        self.assertFalse(collection.execute_passive_resource_collection(job.pk, fetcher=fetcher))
        self.connection.request.assert_called_once()
        with self.assertRaises(PermissionDenied): lifecycle.read_passive_header_observation(project=self.project, actor=self.owner, job_id=job.pk)
        job.output = {}; self.assertRaises(ValidationError, job.save, update_fields=["output"])

    def test_named_permission_atomic_retry_schedule_and_model_payload_denials(self):
        for data in ({**self.data, "collection_permission": 1}, {**self.data, "observations": ["response_headers"]},
            {"origin": self.project.canonical_origin, "observations": ["certificate_dates", "negotiated_tls"], "collection_permission": True}):
            with self.assertRaises(ValidationError): self.queue(data=data)
        with self.assertRaises(PermissionDenied): self.queue(actor=self.member)
        job = self.queue(); fetcher = self.transport()
        with transaction.atomic(), self.assertRaises(ValidationError): collection.execute_passive_resource_collection(job.pk, fetcher=fetcher)
        self.connection.request.assert_not_called()
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, idempotency_key="retry", retry_of=job)
        with self.assertRaises(ValidationError):
            JobStep.objects.create(job=job, sequence=2, name=collection.STAGE, status="running", output={"method": collection.METHOD, "state": "attempted"})
        with self.assertRaises(ValidationError): Artifact.objects.create(job=job, project=self.project, key="private", content_type="text/html", size_bytes=1)
        with self.assertRaises(ValidationError): self.queue(data={**self.data, "url": "http://security.example.com/public"})
