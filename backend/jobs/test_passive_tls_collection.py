import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier, Event
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import close_old_connections, transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import read_project_artifact
from tenancy.models import OrganizationMembership
from . import passive_header_collection as lifecycle
from . import passive_tls_collection as collection
from . import test_passive_header_collection as fixtures
from .api import _job_payload
from .crawling import CrawlScope, FetchError, SafeFetcher
from .models import Artifact, JobRun, JobStatus, JobStep, UsageReservation
from .recovery import reconcile_stuck_passive_tls
from .services import dispatch_pending, queue_job, retry_job
from .tasks import execute_passive_tls_collection_task
from .usage import reconcile_usage


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class PassiveTLSCollectionTests(TransactionTestCase):
    verified = fixtures.PassiveHeaderCollectionTests.verified

    def setUp(self):
        fixtures.PassiveHeaderCollectionTests.setUp(self)
        self.data = {"origin": self.project.canonical_origin, "observations": ["certificate_dates", "negotiated_tls"],
                     "collection_permission": True}

    def queue(self, key="tls-request", **changes):
        with patch("jobs.tasks.execute_passive_tls_collection_task.apply_async") as task:
            job = collection.queue_passive_tls_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def transport(self, *, on_dns=None, on_connect=None, on_metadata=None):
        sock = Mock()
        certificate = {"notBefore": "Jan  1 00:00:00 2020 GMT", "notAfter": "Jan  1 00:00:00 2040 GMT",
                       "subject": "private", "OCSP": ("http://127.0.0.1/private",)}
        sock.getpeercert.side_effect = lambda: (on_metadata() if on_metadata else None, certificate)[1]
        sock.version.return_value = "TLSv1.3"; sock.cipher.return_value = ("TLS_AES_256_GCM_SHA384", "TLSv1.2", 256)
        self.connection = Mock(sock=sock)
        self.connection.connect.side_effect = on_connect
        def resolver(*args):
            if on_dns: on_dns()
            return ["93.184.216.34"]
        return SafeFetcher(CrawlScope(frozenset({urlsplit(self.project.canonical_origin).hostname})), resolver=resolver,
                           connection_factory=lambda *args: self.connection)

    def read(self, job):
        return collection.read_passive_tls_observation(project=self.project, actor=self.owner, job_id=job.pk)

    def test_genuine_once_only_private_original_date_provenance_usage_and_generic_metadata_only(self):
        job = self.queue()
        self.dispatch.assert_called_once_with(args=[job.pk], queue="audit", task_id=f"job-{job.pk}", retry=False)
        self.assertEqual((job.method_version, job.usage.provider, job.usage.reserved_units), (collection.METHOD, "passive_security", 1))
        self.assertEqual(self.queue().pk, job.pk); self.dispatch.assert_not_called()
        fetcher = self.transport()
        with patch("socket.create_connection", side_effect=AssertionError("real egress")):
            self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        self.connection.connect.assert_called_once(); self.connection.request.assert_not_called()
        job.refresh_from_db(); job.usage.refresh_from_db()
        self.assertEqual((job.status, job.usage.actual_units), ("succeeded", 1))
        result = self.read(job)["collection"]
        self.assertEqual(result["observed_at"], result["evidence"]["observed_at"])
        self.assertEqual(job.citations.get().observed_at.isoformat(timespec="microseconds"), result["observed_at"])
        self.assertEqual(job.citations.get().source_url, self.project.canonical_origin)
        self.assertEqual(job.steps.get().output, {"method": collection.METHOD, "state": "collected"})
        self.assertNotIn("status", result); self.assertNotIn("url", result)
        self.assertNotIn("private", json.dumps(result)); self.assertNotIn("subject", json.dumps(result))
        artifact = job.artifacts.get(); content = read_project_artifact(project=self.project, key=artifact.key)
        self.assertEqual(json.loads(content), result)
        self.assertFalse(set(_job_payload(job, detailed=True)) & {"output", "steps", "citations", "artifacts"})
        self.assertFalse(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        self.connection.connect.assert_called_once()
        with self.assertRaises(ValidationError): job.output = {}; job.save(update_fields=["output"])
        with self.assertRaises(PermissionDenied): lifecycle.read_passive_header_observation(project=self.project, actor=self.owner, job_id=job.pk)

    def test_header_permission_wrong_actor_outer_atomic_retry_schedule_and_model_payloads_deny(self):
        for data in ({"url": self.project.canonical_origin + "/", "observations": ["response_headers"], "collection_permission": True},
            {**self.data, "collection_permission": 1}, {**self.data, "observations": ["response_headers"]}):
            with self.assertRaises(ValidationError): self.queue(data=data)
        with self.assertRaises(PermissionDenied): self.queue(actor=self.member)
        job = self.queue()
        fetcher = self.transport()
        with transaction.atomic(), self.assertRaises(ValidationError): collection.execute_passive_tls_collection(job.pk, fetcher=fetcher)
        self.connection.connect.assert_not_called()
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, idempotency_key="retry", retry_of=job)
        with self.assertRaises(ValidationError):
            JobStep.objects.create(job=job, sequence=2, name=collection.STAGE, status="running",
                                   output={"method": collection.METHOD, "state": "attempted"})
        with self.assertRaises(ValidationError):
            Artifact.objects.create(job=job, project=self.project, key="private", content_type="text/plain", size_bytes=1)
        self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        with self.assertRaises(PermissionDenied): self.queue(actor=self.owner, data={**self.data, "origin": "https://www.security.example.com"})

    def test_uncertain_and_categorical_failure_stale_recovery_and_task_wrapper_do_not_replay(self):
        job = self.queue(); fetcher = self.transport()
        self.connection.connect.side_effect = FetchError("tls_observation_failed")
        self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); self.assertEqual((job.status, job.error_category), ("failed", "tls_observation_failed"))
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="retry")
        self.assertFalse(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher)); self.connection.connect.assert_called_once()
        unknown = self.queue("unknown")
        unknown.status = JobStatus.RUNNING; unknown.save(update_fields=["status", "updated_at"])
        JobStep.objects.create(job=unknown, sequence=1, name=collection.STAGE, status="running",
                               output={"method": collection.METHOD, "state": "attempted"})
        JobRun.objects.filter(pk=unknown.pk).update(updated_at=timezone.now() - timedelta(minutes=5))
        self.assertEqual(reconcile_stuck_passive_tls(), 1); self.assertEqual(reconcile_stuck_passive_tls(), 0)
        unknown.refresh_from_db(); unknown.usage.refresh_from_db()
        self.assertEqual((unknown.error_category, unknown.usage.actual_units), ("request_outcome_unknown", 1))
        UsageReservation.objects.filter(job=unknown).update(state="reserved", actual_units=0, settled_at=None)
        self.assertEqual(reconcile_usage(), 1)
        unknown.usage.refresh_from_db(); self.assertEqual(unknown.usage.actual_units, 1)
        with patch("jobs.passive_tls_collection.execute_passive_tls_collection", return_value=False) as execute:
            self.assertFalse(execute_passive_tls_collection_task.run(unknown.pk)); execute.assert_called_once_with(unknown.pk)

    def test_broker_outage_and_hidden_original_reservation_drift_deny_capture(self):
        job = self.queue(key="broker")
        JobRun.objects.filter(pk=job.pk).update(dispatched_at=None)
        with patch("jobs.tasks.execute_passive_tls_collection_task.apply_async", side_effect=OSError("fixture broker")):
            self.assertFalse(dispatch_pending(job.pk))
        with patch("jobs.tasks.execute_passive_tls_collection_task.apply_async") as task:
            self.assertTrue(dispatch_pending(job.pk)); self.assertFalse(dispatch_pending(job.pk))
            task.assert_called_once_with(args=[job.pk], queue="audit", task_id=f"job-{job.pk}", retry=False)
        stamp = job.usage.created_at
        def changed():
            UsageReservation.objects.filter(job=job).update(created_at=stamp + timedelta(microseconds=1))
        self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=self.transport(on_connect=changed)))
        self.connection.connect.assert_called_once(); self.connection.sock.getpeercert.assert_not_called()
        job.refresh_from_db(); job.usage.refresh_from_db()
        self.assertEqual((job.status, job.error_category, job.output, job.artifacts.count(), job.usage.actual_units),
            ("cancelled", "source_scope_changed", {}, 0, 1))

    def test_full_source_job_usage_and_cancellation_fences_after_private_write_and_read(self):
        for boundary in ("write", "read"):
            job = self.queue(key=boundary)
            fetcher = self.transport()
            original_write, original_read = lifecycle.save_project_artifact, lifecycle.read_project_artifact
            def lose_write(**kwargs):
                key = original_write(**kwargs)
                OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="member")
                return key
            if boundary == "write":
                with patch.object(lifecycle, "save_project_artifact", lose_write):
                    self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
                job.refresh_from_db(); self.assertEqual((job.status, job.output, job.artifacts.count()), ("cancelled", {}, 0))
                OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="owner")
            else:
                self.assertTrue(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
                def changed_read(**kwargs):
                    content = original_read(**kwargs)
                    JobStep.objects.filter(job=job).update(error_category="hidden")
                    return content
                with patch.object(lifecycle, "read_project_artifact", changed_read), self.assertRaises(PermissionDenied): self.read(job)

    def test_postgresql_same_key_queue_race_preserves_one_original_request_and_reservation(self):
        barrier = Barrier(2)
        def queue():
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                with patch("celery.app.task.Task.apply_async"):
                    return collection.queue_passive_tls_collection(project=self.project, actor=self.owner,
                        data=self.data, idempotency_key="same-key").pk
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool:
            ids = list(pool.map(lambda unused: queue(), range(2)))
        self.assertEqual(ids[0], ids[1])
        self.assertEqual(JobRun.objects.filter(handler=collection.HANDLER, idempotency_key="same-key").count(), 1)

    def test_live_advisory_duplicate_and_stale_recovery_do_not_repeat_active_handshake(self):
        job = self.queue(key="active")
        started, release = Event(), Event()
        def wait():
            started.set()
            if not release.wait(timeout=10): raise AssertionError("Fixture did not release handshake")
        fetcher = self.transport(on_metadata=wait)
        def execute():
            close_old_connections()
            try: return collection.execute_passive_tls_collection(job.pk, fetcher=fetcher)
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(execute)
            try:
                self.assertTrue(started.wait(timeout=10))
                JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now() - timedelta(minutes=2))
                self.assertEqual(reconcile_stuck_passive_tls(), 0)
                self.assertFalse(collection.execute_passive_tls_collection(job.pk, fetcher=fetcher))
            finally: release.set()
            self.assertTrue(future.result(timeout=10))
        self.connection.connect.assert_called_once(); self.connection.request.assert_not_called()
        job.refresh_from_db(); self.assertEqual(job.status, "succeeded")
