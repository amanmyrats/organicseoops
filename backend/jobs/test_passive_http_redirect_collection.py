from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier, Event
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import close_old_connections, transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, OrganizationTrial
from tenancy.services import update_project, revoke_origin_verification
from . import passive_header_collection as lifecycle
from . import passive_http_redirect_collection as collection
from . import test_passive_header_collection as fixtures
from . import test_security as verification_fixtures
from .models import JobRun, JobStep
from .recovery import reconcile_stuck_passive_http_redirects
from .services import queue_job
from .usage import UsageLimitError


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveHTTPRedirectCollectionTests(TransactionTestCase):
    verified = fixtures.PassiveHeaderCollectionTests.verified
    transport = fixtures.PassiveHeaderCollectionTests.transport
    WIRE = b"HTTP/1.1 301 Moved\r\nLocation: https://security.example.com/private?secret=value\r\nSet-Cookie: private=secret\r\n\r\nprivate body"

    def setUp(self):
        dispatch = patch("celery.app.task.Task.apply_async")
        dispatch.start(); self.addCleanup(dispatch.stop)
        verification_fixtures.OriginVerificationTests.setUp(self)
        self.https_origin = self.project.canonical_origin
        self.project = update_project(project=self.project, user=self.owner, canonical_origin="http://security.example.com",
            aliases=[self.https_origin])
        self.verification = self.verified()
        self.data = {"url": self.project.canonical_origin + "/public", "observations": ["http_response_location"], "collection_permission": True}

    def queue(self, key="http-redirect-request", **changes):
        with patch("jobs.tasks.execute_passive_http_redirect_collection_task.apply_async") as task:
            job = collection.queue_passive_http_redirect_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def collect(self, job, **transport):
        return collection.execute_passive_http_redirect_collection(job.pk, fetcher=self.transport(wire=self.WIRE, **transport))

    def read(self, job, actor=None):
        return collection.read_passive_http_redirect_observation(project=self.project, actor=actor or self.owner, job_id=job.pk)

    def test_independent_http_permission_ownership_manual_models_outer_atomic_and_expired_queue(self):
        for changes in ({"collection_permission": 1}, {"observations": ["response_location"]}, {"observations": ["response_headers"]},
            {"url": self.https_origin + "/public"}):
            with self.assertRaises(ValidationError): self.queue(data={**self.data, **changes})
        with self.assertRaises(PermissionDenied): self.queue(actor=self.member)
        with self.assertRaises((PermissionDenied, ValidationError)):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot={}, idempotency_key="bad-config")
        with transaction.atomic():
            revoke_origin_verification(verification=self.verification, user=self.owner)
            self.verified(self.https_origin)
            with self.assertRaises(PermissionDenied): self.queue("https-only")
            transaction.set_rollback(True)
        self.verification.refresh_from_db()
        job = self.queue()
        with transaction.atomic(), self.assertRaises(ValidationError): self.collect(job)
        self.connection.request.assert_not_called(); self.assertFalse(job.steps.exists())
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner, handler=collection.HANDLER,
                method_version=collection.METHOD, input_snapshot=self.data, config_snapshot=job.config_snapshot, scheduled_for=timezone.now())
        with self.assertRaises(ValidationError):
            JobStep.objects.create(job=job, sequence=2, name=collection.STAGE, status="running", output={"method": collection.METHOD, "state": "attempted"})
        start = timezone.now() - timedelta(days=31)
        OrganizationTrial.objects.filter(organization=self.organization).update(started_at=start, ends_at=start + timedelta(days=30))
        with self.assertRaises(UsageLimitError): self.queue("expired")

    def test_natural_expiry_inside_connected_current_source_read_stops_http_get(self):
        job = self.queue("slow-connected-source"); now = [timezone.now()]; connected = False
        end = self.organization.trial.ends_at; validate = lifecycle.validate_job
        def connect():
            nonlocal connected
            connected = True
        def slow_source(*args, **kwargs):
            result = validate(*args, **kwargs)
            if connected and kwargs.get("current"): now[0] = end
            return result
        with patch.object(lifecycle, "validate_job", slow_source), patch("jobs.usage.timezone.now", side_effect=lambda: now[0]):
            self.collect(job, on_connect=connect)
        self.connection.request.assert_not_called(); job.refresh_from_db()
        self.assertEqual((job.status, job.error_category, job.output, job.usage.actual_units), ("cancelled", "trial_unavailable", {}, 1))

    def test_last_source_metadata_and_private_read_recheck_independent_authority_and_natural_expiry(self):
        job = self.queue(); self.collect(job); job.refresh_from_db()
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")
        expected = self.read(job, self.member)
        for boundary in ("source", "metadata", "bytes"):
            with transaction.atomic():
                now = [timezone.now()]; end = self.organization.trial.ends_at; calls = 0
                original = {"source": lifecycle.selection_snapshot, "metadata": lifecycle._read_metadata, "bytes": lifecycle.read_project_artifact}[boundary]
                def slow(*args, **kwargs):
                    nonlocal calls
                    result = original(*args, **kwargs); calls += 1
                    if boundary == "source" and calls == 4 or boundary == "metadata" and calls == 2: now[0] = end
                    elif boundary == "bytes": OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="viewer")
                    return result
                attribute = {"source": "selection_snapshot", "metadata": "_read_metadata", "bytes": "read_project_artifact"}[boundary]
                with patch.object(lifecycle, attribute, slow), patch("jobs.usage.timezone.now", side_effect=lambda: now[0]):
                    with self.assertRaises((PermissionDenied, ValidationError)): self.read(job, self.member)
                transaction.set_rollback(True)
        self.assertEqual(self.read(job, self.member), expected)

    def test_postgresql_duplicate_queue_and_live_advisory_recovery_do_not_repeat_http_request(self):
        barrier = Barrier(2)
        def queue():
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                return self.queue("concurrent").pk
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool: ids = list(pool.map(lambda _: queue(), range(2)))
        self.assertEqual(ids[0], ids[1])
        job = self.queue("active"); started, release = Event(), Event()
        def wait():
            started.set()
            if not release.wait(timeout=10): raise AssertionError("Release fixture transport")
        def execute():
            close_old_connections()
            try: return self.collect(job, on_response=wait)
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(execute)
            try:
                self.assertTrue(started.wait(timeout=10))
                JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now() - timedelta(minutes=2))
                self.assertEqual(reconcile_stuck_passive_http_redirects(), 0)
                self.assertFalse(collection.execute_passive_http_redirect_collection(job.pk))
            finally: release.set()
            self.assertTrue(future.result(timeout=10))
        self.connection.request.assert_called_once(); job.refresh_from_db(); self.assertEqual(job.status, "succeeded")
