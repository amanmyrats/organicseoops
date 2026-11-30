import json
from datetime import timedelta
from unittest.mock import patch
from cryptography.fernet import Fernet

from providers.performance_key import set_organization_performance_key
from providers.models import OrganizationPerformanceKey
from . import test_competitor_lab as lab_fixtures
from .crawling import CrawlScope, SafeFetcher

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone
from kombu.exceptions import OperationalError

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationTrial
from . import competitor_collection as lifecycle, competitor_lab_collection as collection
from . import test_competitor_collection as fixtures
from .models import JobRun, JobStep, UsageReservation
from .recovery import reconcile_stuck_competitor_roots
from .services import cancel_job, dispatch_pending, execute_job, queue_job, retry_job
from .usage import UsageLimitError, reconcile_usage


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, PERFORMANCE_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), GOOGLE_PERFORMANCE_API_KEY="",
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorLabCollectionTests(TransactionTestCase):
    def setUp(self):
        fixtures.CompetitorCollectionTests.setUp(self)
        self.data.update(url=self.data["origin"] + "/selected/article",strategy="mobile",provider_processing_permission=True)
        self.key=set_organization_performance_key(actor=self.owner,organization=self.organization,value="fixture_org_key_with_32_characters")
    transport = fixtures.CompetitorCollectionTests.transport
    revoke = fixtures.CompetitorCollectionTests.revoke


    def queue(self, key="page-request", **changes):
        with patch("jobs.tasks.execute_competitor_lab_collection_task.apply_async") as task:
            job = collection.queue_competitor_lab_collection(**{**dict(project=self.project, actor=self.owner,
                data=self.data, idempotency_key=key), **changes})
        self.dispatch = task
        return job

    def fetcher(self, *, boundary=None, mutate=None, robots=b"User-agent: *\nDisallow:\n", payload=None):
        payload=lab_fixtures.CompetitorLabTests().payload(url=self.data["url"],strategy=self.data["strategy"]) if payload is None else payload
        documents=[]
        for body,kind in ((robots,"text/plain"),(json.dumps(payload).encode(),"application/json")):
            _,conn,response,*_=self.transport(body,fields=f"Content-Length: {len(body)}\r\nContent-Type: {kind}\r\n".encode())
            documents.append(conn)
        self.connections=[]
        def factory(*args):
            conn=documents[len(self.connections)];self.connections.append(conn)
            if boundary=="connected" or boundary=="provider_connected" and len(self.connections)==2:conn.connect.side_effect=mutate
            if boundary=="completion":
                response=conn.getresponse.return_value
                conn.getresponse.side_effect=lambda:(mutate(),response)[1]
            return conn
        def resolver(*args):
            if boundary=="dns":mutate()
            return ["93.184.216.34"]
        return SafeFetcher(CrawlScope(frozenset({"competitor.example.invalid"}),kind="competitor"),
            resolver=resolver,connection_factory=factory,max_redirects=0,timeout=8,max_bytes=131072)


    def read(self, job, *, actor=None):
        return collection.read_competitor_lab_observation(project=self.project, actor=actor or self.owner, job_id=job.pk)

    def test_exact_independent_rights_original_method_models_manual_outer_atomic_and_expired_queue(self):
        OrganizationPerformanceKey.objects.filter(pk=self.key.pk).update(rotated_at=timezone.now().replace(microsecond=0))
        for key in ("collection_permission", "provider_processing_permission", "use_permission", "storage_permission"):
            for value in (False, 1, "true", None):
                with self.subTest(key=key, value=value), self.assertRaises(ValidationError): self.queue(data={**self.data, key: value})
        with self.assertRaises(PermissionDenied): self.queue(actor=self.foreign)
        config = collection.selection_snapshot(self.project, self.owner, self.data)
        for invalid in (None, [], True, {}):
            with self.assertRaises(ValidationError):collection.validate_result(invalid,config["binding"])
        with self.assertRaises(ValidationError):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot={**config, "method": lifecycle.METHOD}, idempotency_key="old")
        job = self.queue()
        with transaction.atomic(), self.assertRaises(ValidationError): collection.execute_competitor_lab_collection(job.pk, fetcher=self.fetcher())
        self.assertFalse(job.steps.exists())
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner,
                handler=collection.HANDLER, method_version=collection.METHOD, input_snapshot=self.data,
                config_snapshot=config, scheduled_for=timezone.now())
        for url in (self.data["origin"] + "/", self.data["origin"] + "/selected/article?secret=value", "https://foreign.example.invalid/page"):
            with self.subTest(url=url), self.assertRaises((ValidationError, PermissionDenied)): self.queue("invalid-uri", data={**self.data, "url": url})
        with self.assertRaises(ValidationError): self.queue("missing-uri", data={key: value for key, value in self.data.items() if key != "url"})
        with self.assertRaises((ValidationError, PermissionDenied)): self.queue(data={**self.data, "url": self.data["origin"] + "/other"})
        changed = {**config, "binding": {**config["binding"], "url": self.data["origin"] + "/other"}}
        with self.assertRaises((ValidationError, PermissionDenied)):
            queue_job(project=self.project, actor=self.owner, handler=collection.HANDLER, input_snapshot=self.data,
                config_snapshot=changed, idempotency_key="mismatched-url")
        now = timezone.now()
        OrganizationTrial.objects.filter(organization=self.organization).update(started_at=now-timedelta(days=31), ends_at=now-timedelta(days=1))
        with self.assertRaises(UsageLimitError): self.queue("expired")

    def test_broker_recovery_committed_unknown_cancel_task_and_usage_never_replay(self):
        job = self.queue(); JobRun.objects.filter(pk=job.pk).update(dispatched_at=None)
        with patch("jobs.tasks.execute_competitor_lab_collection_task.apply_async", side_effect=OperationalError("Fixture broker")):
            self.assertFalse(dispatch_pending(job.pk))
        with patch("jobs.tasks.execute_competitor_lab_collection_task.apply_async") as task:
            self.assertTrue(dispatch_pending(job.pk)); self.assertFalse(dispatch_pending(job.pk)); task.assert_called_once()
        job.status = "running"; job.save(update_fields=["status", "updated_at"])
        JobStep.objects.create(job=job, sequence=1, name=collection.STAGE, status="running", output={"method": collection.METHOD, "state": "attempted"})
        JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now()-timedelta(seconds=120))
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No uncertain replay")):
            self.assertEqual(reconcile_stuck_competitor_roots(), 1); self.assertEqual(reconcile_stuck_competitor_roots(), 0)
            self.assertFalse(execute_job(job.pk))
        job.refresh_from_db(); self.assertEqual((job.error_category, job.usage.actual_units), ("request_outcome_unknown", 1))
        with self.assertRaises(ValidationError): retry_job(job=job, actor=self.owner, idempotency_key="retry")
        UsageReservation.objects.filter(job=job).update(state="reserved", actual_units=0, settled_at=None)
        self.assertEqual(reconcile_usage(), 1); job.refresh_from_db(); self.assertEqual(job.usage.actual_units, 1)
        cancelled = self.queue("cancel"); cancel_job(job=cancelled, actor=self.admin)
        self.assertFalse(collection.execute_competitor_lab_collection(cancelled.pk, fetcher=self.fetcher()))
        cancelled.refresh_from_db(); self.assertEqual(cancelled.usage.actual_units, 0)
        from .tasks import execute_competitor_lab_collection_task
        with patch.object(collection, "execute_competitor_lab_collection", return_value=False) as handler:
            self.assertFalse(execute_competitor_lab_collection_task.run(job.pk)); handler.assert_called_once_with(job.pk)
        self.assertEqual(execute_competitor_lab_collection_task.max_retries, 0)

