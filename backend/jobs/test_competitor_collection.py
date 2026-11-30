from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import close_old_connections, transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone
from kombu.exceptions import OperationalError

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, OrganizationTrial
from . import competitor_collection as collection
from . import test_competitor_source as source_fixtures
from . import test_passive_resource_transport as transport_fixtures
from .crawling import CrawlScope, SafeFetcher
from .models import JobRun, JobStep, UsageReservation
from .recovery import reconcile_stuck_competitor_roots
from .services import cancel_job, dispatch_pending, queue_job, retry_job
from .usage import UsageLimitError, reconcile_usage


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorCollectionTests(TransactionTestCase):
    transport = transport_fixtures.PassiveResourceTransportTests.transport

    def setUp(self):
        dispatch = patch("celery.app.task.Task.apply_async")
        dispatch.start(); self.addCleanup(dispatch.stop)
        source_fixtures.CompetitorSourceTests.setUp(self)
        self.data = {"origin": source_fixtures.COMPETITOR, "collection_permission": True,
            "use_permission": True, "storage_permission": True}

    def queue(self, key="competitor-request", **changes):
        with patch("jobs.tasks.execute_competitor_collection_task.apply_async") as task:
            job = collection.queue_competitor_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def fetcher(self, *, boundary=None, mutate=None, robots=b"User-agent: *\nDisallow:\n", body=None):
        documents = []
        for body, kind in ((robots, "text/plain"),
            (body if body is not None else b'<title>Public fixture</title><h1>Title</h1><p>private-contact@example.invalid</p>', "text/html; charset=utf-8")):
            _, conn, response, *_ = self.transport(body, fields=(f"Content-Length: {len(body)}\r\nContent-Type: {kind}\r\n"
                "Set-Cookie: private=secret\r\n").encode())
            documents.append(conn)
        self.connections = []
        def factory(*args):
            conn = documents[len(self.connections)]
            self.connections.append(conn)
            if boundary == "connected": conn.connect.side_effect = mutate
            if boundary == "completion":
                response = conn.getresponse.return_value
                conn.getresponse.side_effect = lambda: (mutate(), response)[1]
            return conn
        def resolver(*args):
            if boundary == "dns": mutate()
            return ["93.184.216.34"]
        return SafeFetcher(CrawlScope(frozenset({"competitor.example.invalid"}), kind="competitor"),
            resolver=resolver, connection_factory=factory, max_redirects=0, timeout=8, max_bytes=131072)

    def read(self, job, *, actor=None):
        return collection.read_competitor_observation(project=self.project, actor=actor or self.owner, job_id=job.pk)

    def revoke(self):
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")

    def test_exact_rights_source_retry_schedule_and_commercial_queue_denials(self):
        for key in ("collection_permission", "use_permission", "storage_permission"):
            for value in (False, 1, "true", None):
                with self.subTest(key=key, value=value), self.assertRaises(ValidationError):
                    self.queue(data={**self.data, key: value})
        with self.assertRaises(PermissionDenied): self.queue(actor=self.foreign)
        with self.assertRaises((PermissionDenied, ValidationError)):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot={}, idempotency_key="bad-config")
        job = self.queue()
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, idempotency_key="retry", retry_of=job)
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner,
                handler=collection.HANDLER, method_version=collection.METHOD, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, scheduled_for=timezone.now())
        now = timezone.now()
        OrganizationTrial.objects.filter(organization=self.organization).update(started_at=now - timedelta(days=31), ends_at=now - timedelta(days=1))
        with self.assertRaises(UsageLimitError): self.queue("expired")

    def test_broker_unknown_attempt_recovery_cancel_fixed_error_and_usage_do_not_replay(self):
        job = self.queue()
        JobRun.objects.filter(pk=job.pk).update(dispatched_at=None)
        with patch("jobs.tasks.execute_competitor_collection_task.apply_async", side_effect=OperationalError("Fixture broker")):
            self.assertFalse(dispatch_pending(job.pk))
        with patch("jobs.tasks.execute_competitor_collection_task.apply_async") as task:
            self.assertTrue(dispatch_pending(job.pk)); self.assertFalse(dispatch_pending(job.pk)); task.assert_called_once()
        fetcher = self.fetcher(robots=b"User-agent: *\nDisallow: /\n")
        collection.execute_competitor_collection(job.pk, fetcher=fetcher)
        job.refresh_from_db(); self.assertEqual((job.status, job.error_category), ("failed", "static_source_robots_denied"))
        self.assertEqual(len(self.connections), 1)
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="retry-failed")
        cancelled = self.queue("cancel")
        cancel_job(job=cancelled, actor=self.owner)
        self.assertFalse(collection.execute_competitor_collection(cancelled.pk, fetcher=self.fetcher()))
        cancelled.refresh_from_db(); self.assertEqual(cancelled.usage.actual_units, 0)
        unknown = self.queue("unknown")
        unknown.status = "running"; unknown.save(update_fields=["status", "updated_at"])
        JobStep.objects.create(job=unknown, sequence=1, name=collection.STAGE, status="running",
            output={"method": collection.METHOD, "state": "attempted"})
        JobRun.objects.filter(pk=unknown.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No uncertain replay")):
            self.assertEqual(reconcile_stuck_competitor_roots(), 1); self.assertEqual(reconcile_stuck_competitor_roots(), 0)
            self.assertFalse(collection.execute_competitor_collection(unknown.pk))
        unknown.refresh_from_db(); self.assertEqual(unknown.error_category, "request_outcome_unknown")
        self.assertEqual(unknown.usage.actual_units, 1)
        UsageReservation.objects.filter(job=unknown).update(state="reserved", actual_units=0, settled_at=None)
        self.assertEqual(reconcile_usage(), 1); unknown.refresh_from_db(); self.assertEqual(unknown.usage.actual_units, 1)

    def test_outer_atomic_and_two_connection_queue_once(self):
        job = self.queue()
        with transaction.atomic(), self.assertRaises(ValidationError): collection.execute_competitor_collection(job.pk, fetcher=self.fetcher())
        self.assertFalse(job.steps.exists())
        barrier = Barrier(2)
        def concurrent_queue():
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                return collection.queue_competitor_collection(project=self.project, actor=self.owner,
                    data=self.data, idempotency_key="concurrent").pk
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: concurrent_queue(), range(2)))
        self.assertEqual(results[0], results[1])
        self.assertEqual(JobRun.objects.filter(handler=collection.HANDLER, idempotency_key="concurrent").count(), 1)
