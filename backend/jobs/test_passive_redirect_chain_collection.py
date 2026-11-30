from datetime import timedelta
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationTrial
from tenancy.services import revoke_origin_verification
from . import passive_redirect_chain_collection as collection
from . import test_passive_redirect_chain_source as source_fixtures
from . import test_passive_redirect_chain_transport as transport_fixtures
from .crawling import CrawlScope
from .models import JobRun, JobStep
from .services import queue_job, retry_job
from .usage import UsageLimitError


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveRedirectChainCollectionTests(TransactionTestCase):
    verified = source_fixtures.PassiveRedirectChainSourceTests.verified

    def setUp(self):
        dispatch = patch("celery.app.task.Task.apply_async")
        dispatch.start(); self.addCleanup(dispatch.stop)
        source_fixtures.PassiveRedirectChainSourceTests.setUp(self)
        self.http_verification, self.https_verification = self.verified(self.http), self.verified(self.https)
        self.data = {"url": self.http + "/public", "target_urls": [self.https + "/public"],
            "observations": ["redirect_chain"], "collection_permission": True}

    def queue(self, key="chain-request", **changes):
        with patch("jobs.tasks.execute_passive_redirect_chain_collection_task.apply_async") as task:
            job = collection.queue_passive_redirect_chain_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def transport(self, data=None):
        data = data or self.data
        wires = [f"HTTP/1.1 301 Moved\r\nLocation: {url}\r\nSet-Cookie: private=secret\r\n\r\nprivate body".encode()
            for url in data["target_urls"]] + [b"HTTP/1.1 200 OK\r\nServer: private\r\n\r\nprivate body"]
        case = transport_fixtures.PassiveRedirectChainTransportTests(); self.addCleanup(case.doCleanups)
        fetcher, connections, responses, factory, resolver = case.transport(*wires)
        fetcher.scope = CrawlScope(frozenset({"security.example.com", "www.security.example.com"}))
        return fetcher, connections, responses, factory, resolver

    def collect(self, job, fetcher=None):
        return collection.execute_passive_redirect_chain_collection(job.pk, fetcher=fetcher or self.transport()[0])

    def read(self, job, actor=None):
        return collection.read_passive_redirect_chain_observation(project=self.project, actor=actor or self.owner, job_id=job.pk)

    def test_exact_permissions_current_all_origins_manual_models_atomic_retry_and_expired_queue(self):
        for changes in ({"collection_permission": 1}, {"observations": ["response_location"]},
            {"target_urls": [self.https + "/public?"]}, {"target_urls": [self.data["url"]]}):
            with self.assertRaises(ValidationError): self.queue(data={**self.data, **changes})
        with self.assertRaises(PermissionDenied): self.queue(actor=self.member)
        with self.assertRaises((PermissionDenied, ValidationError)):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot={}, idempotency_key="bad-config")
        with transaction.atomic():
            revoke_origin_verification(verification=self.https_verification, user=self.owner)
            with self.assertRaises(PermissionDenied): self.queue("missing-target-grant")
            transaction.set_rollback(True)
        job = self.queue(); fetcher, connections, *_ = self.transport()
        with transaction.atomic(), self.assertRaises(ValidationError): self.collect(job, fetcher)
        self.assertFalse(job.steps.exists()); connections[0].request.assert_not_called()
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner, handler=collection.HANDLER,
                method_version=collection.METHOD, input_snapshot=self.data, config_snapshot=job.config_snapshot, scheduled_for=timezone.now())
        with self.assertRaises(ValidationError):
            JobStep.objects.create(job=job, sequence=2, name=collection.STAGE, status="running", output={"method": collection.METHOD, "state": "attempted"})
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=job.config_snapshot, idempotency_key="retry", retry_of=job)
        def unselected(url, **kwargs): kwargs["before_request"](self.http + "/unselected")
        fetcher.fetch = unselected; self.collect(job, fetcher)
        job.refresh_from_db(); self.assertEqual((job.status, job.output, job.usage.actual_units), ("failed", {}, 1))
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="retry-failed")
        trial = self.organization.trial
        start = timezone.now() - timedelta(days=31)
        OrganizationTrial.objects.filter(pk=trial.pk).update(started_at=start, ends_at=start + timedelta(days=30))
        with self.assertRaises(UsageLimitError): self.queue("expired")
        OrganizationTrial.objects.filter(pk=trial.pk).update(started_at=trial.started_at, ends_at=trial.ends_at)
        revoked = self.queue("revoked-before-attempt")
        revoke_origin_verification(verification=self.https_verification, user=self.owner)
        fetcher, connections, *_ = self.transport(); self.collect(revoked, fetcher); revoked.refresh_from_db()
        self.assertEqual((revoked.status, revoked.usage.actual_units, revoked.steps.count()), ("cancelled", 0, 0))
        connections[0].request.assert_not_called()
