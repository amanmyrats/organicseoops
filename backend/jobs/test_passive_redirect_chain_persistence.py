from unittest.mock import patch

from django.contrib import admin
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.db.models.deletion import ProtectedError
from django.test import override_settings, RequestFactory, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import Project
from . import passive_redirect_chain_collection as collector
from . import passive_redirect_chain_findings as findings
from . import test_passive_header_findings as header_checks
from . import test_passive_redirect_chain_collection as fixtures
from . import test_passive_redirect_chain_transport as transport_fixtures
from .models import Finding, JobRun, Opportunity, Recommendation


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveRedirectChainFindingTests(TransactionTestCase):
    verified = fixtures.PassiveRedirectChainCollectionTests.verified
    queue = fixtures.PassiveRedirectChainCollectionTests.queue

    def setUp(self):
        fixtures.PassiveRedirectChainCollectionTests.setUp(self)
        self.data = {**self.data, "url": self.https + "/public", "target_urls": [self.http + "/public"]}

    def collected(self, key="chain-facts", *, loop=True, max_redirects=5, fields=None):
        job = self.queue(key)
        case = transport_fixtures.PassiveRedirectChainTransportTests(); self.addCleanup(case.doCleanups)
        urls = [self.data["url"], *self.data["target_urls"]]
        wires = [f"HTTP/1.1 301 Moved\r\nLocation: {url}\r\nSet-Cookie: private=secret\r\n\r\nprivate body".encode() for url in urls[1:]]
        wires.append(f"HTTP/1.1 302 Found\r\nLocation: {urls[0]}\r\n\r\n".encode() if loop else b"HTTP/1.1 200 OK\r\n\r\n")
        if fields is not None: wires = [b"HTTP/1.1 301 Moved\r\n" + fields + b"\r\n"]
        fetcher, self.connections, self.responses, *_ = case.transport(*wires, max_redirects=max_redirects)
        fetcher.scope = fixtures.CrawlScope(frozenset({"security.example.com", "www.security.example.com"}))
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_redirect_chain_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); return job

    def record(self, job, **changes):
        return findings.record_redirect_chain_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def read(self, job, **changes):
        return findings.current_redirect_chain_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})


    def test_genuine_model_immutable_full_original_identity_sql_one_source_and_priority_action_denial(self):
        from .action_review import _opportunity_source
        job = self.collected(); row = self.record(job)[0]
        with self.assertRaises(ValidationError): row.save()
        with self.assertRaises(ProtectedError): job.delete()
        for field in ("source_metric", "source_api_page", "source_diagnostics", "source_indexation", "source_performance",
            "source_passive_header", "source_passive_resource", "source_passive_tls", "source_passive_redirect"):
            with transaction.atomic(), self.assertRaises(IntegrityError) as caught:
                Finding.objects.filter(pk=row.pk).update(**{field + "_id": job.pk})
            self.assertIn("jobs_finding_one_source", str(caught.exception))
        with transaction.atomic(), self.assertRaises(IntegrityError) as caught:
            Finding.objects.filter(pk=row.pk).update(source_passive_redirect_chain=None)
        self.assertIn("jobs_finding_one_source", str(caught.exception))
        recipe = {key: getattr(row, key) for key in findings.FIELDS}
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://foreign.example.invalid")
        for change in ({"project": other}, {"fingerprint": "a" * 64}, {"detector": "invented"}, {"confidence": "high"},
            {"subject": self.http}, {"evidence": {**row.evidence, "binding_sha256": "b" * 64}},
            {"evidence": {**row.evidence, "raw_location": "private"}}):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                Finding(**{**dict(project=self.project, actor=self.owner), **recipe, **change}).full_clean()
        for change in ({"handler": "collect_passive_redirects"}, {"status": "failed"}, {"output": {}}):
            with transaction.atomic():
                JobRun.objects.filter(pk=job.pk).update(**change)
                with self.assertRaises(ValidationError): Finding(project=self.project, actor=self.owner, **recipe).full_clean()
                transaction.set_rollback(True)
        with self.assertRaises(ValidationError): Opportunity.objects.create(project=self.project, finding=row, actor=self.owner, review_reason="Denied")
        opportunity = Opportunity.objects.bulk_create([Opportunity(project=self.project, finding=row, actor=self.owner, review_reason="Corrupt fixture")])[0]
        with self.assertRaises(ValidationError): Recommendation.objects.create(project=self.project, opportunity=opportunity, actor=self.owner, revision=1, draft="Denied")
        recommendation = Recommendation.objects.bulk_create([Recommendation(project=self.project, opportunity=opportunity, actor=self.owner, revision=1, draft="Corrupt fixture")])[0]
        with self.assertRaises(ValidationError): _opportunity_source(self.project, self.owner, opportunity.pk, "update", "")
        request = RequestFactory().get("/admin/"); request.user = self.owner
        self.assertFalse(admin.site._registry[Opportunity].get_queryset(request).filter(pk=opportunity.pk).exists())
        self.assertFalse(admin.site._registry[Recommendation].get_queryset(request).filter(pk=recommendation.pk).exists())
