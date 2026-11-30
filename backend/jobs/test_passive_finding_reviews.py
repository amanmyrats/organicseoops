
from django.contrib import admin
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, override_settings, RequestFactory, TestCase, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_finding_reviews as reviews
from . import test_passive_finding_review_source as fixtures
from . import test_findings as ordinary_fixtures
from .models import Opportunity, Recommendation


class PriorityChecks:
    def decision(self, job, finding, **changes):
        inspected = self.review_source(job, finding)
        return self.record_priority(**{**dict(project=self.project, actor=self.owner, job_id=job.pk,
            finding_id=finding.pk, source_sha256=inspected["source_sha256"], expected_revision=0,
            priority="low", estimated_effort="unknown", business_relevance="unknown", reason="Review this literal dated fact"), **changes})

    def priority(self, job, finding, **changes):
        return self.read_priority(**{**dict(project=self.project, actor=self.owner, job_id=job.pk, finding_id=finding.pk), **changes})

    def test_private_priority_does_not_authorize_ordinary_review_report_admin_intent_action_or_draft(self):
        from .action_review import _opportunity_source
        from .findings import review_finding
        from .intent_mapping import current_query_findings
        from .reporting import create_project_report
        job = self.collected(); finding = self.record(job)[0]; review = self.decision(job, finding)
        client = Client(); client.force_login(self.owner)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/"
        self.assertEqual(client.get(base + "findings/").json()["findings"], [])
        self.assertEqual(client.get(base + "first-audit/").json()["candidates"], [])
        with self.assertRaises(ValidationError):
            review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=1,
                priority="high", estimated_effort="small", business_relevance="high", reason="Ordinary route has no passive authority")
        with self.assertRaises(ValidationError): current_query_findings(self.project, [finding.pk])
        with self.assertRaises(ValidationError): _opportunity_source(self.project, self.owner, review.pk, "update", "")
        with self.assertRaises(ValidationError): Recommendation.objects.create(project=self.project,
            actor=self.owner, opportunity=review, revision=1, draft="No passive draft contract")
        with self.assertRaises(PermissionDenied): create_project_report(project=self.project, actor=self.owner,
            request_key="no-private-priority-in-report", content_format="json", finding_ids=[finding.pk], action_review_ids=[], outcome_ids=[])
        request = RequestFactory().get("/admin/"); request.user = self.owner
        self.assertFalse(admin.site._registry[Opportunity].get_queryset(request).filter(pk=review.pk).exists())


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class HeaderPriorityTests(PriorityChecks, TransactionTestCase):
    setUp = fixtures.HeaderReviewSourceTests.setUp
    verified = fixtures.HeaderReviewSourceTests.verified
    queue = fixtures.HeaderReviewSourceTests.queue
    transport = fixtures.HeaderReviewSourceTests.transport
    collected = fixtures.HeaderReviewSourceTests.collected
    record = fixtures.HeaderReviewSourceTests.record
    review_source = fixtures.HeaderReviewSourceTests.review_source
    source = staticmethod(fixtures.HeaderReviewSourceTests.source)
    family = "header"
    record_priority = staticmethod(reviews.record_header_priority)
    read_priority = staticmethod(reviews.current_header_priority)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class ResourcePriorityTests(PriorityChecks, TransactionTestCase):
    setUp = fixtures.ResourceReviewSourceTests.setUp
    verified = fixtures.ResourceReviewSourceTests.verified
    queue = fixtures.ResourceReviewSourceTests.queue
    transport = fixtures.ResourceReviewSourceTests.transport
    collected = fixtures.ResourceReviewSourceTests.collected
    record = fixtures.ResourceReviewSourceTests.record
    review_source = fixtures.ResourceReviewSourceTests.review_source
    source = staticmethod(fixtures.ResourceReviewSourceTests.source)
    family = "resource"
    record_priority = staticmethod(reviews.record_resource_priority)
    read_priority = staticmethod(reviews.current_resource_priority)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class TLSPriorityTests(PriorityChecks, TransactionTestCase):
    setUp = fixtures.TLSReviewSourceTests.setUp
    verified = fixtures.TLSReviewSourceTests.verified
    queue = fixtures.TLSReviewSourceTests.queue
    transport = fixtures.TLSReviewSourceTests.transport
    collected = fixtures.TLSReviewSourceTests.collected
    record = fixtures.TLSReviewSourceTests.record
    review_source = fixtures.TLSReviewSourceTests.review_source
    source = staticmethod(fixtures.TLSReviewSourceTests.source)
    family = "tls"
    record_priority = staticmethod(reviews.record_tls_priority)
    read_priority = staticmethod(reviews.current_tls_priority)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class RedirectPriorityTests(PriorityChecks, TransactionTestCase):
    setUp = fixtures.RedirectReviewSourceTests.setUp
    verified = fixtures.RedirectReviewSourceTests.verified
    queue = fixtures.RedirectReviewSourceTests.queue
    transport = fixtures.RedirectReviewSourceTests.transport
    collected = fixtures.RedirectReviewSourceTests.collected
    record = fixtures.RedirectReviewSourceTests.record
    review_source = fixtures.RedirectReviewSourceTests.review_source
    source = staticmethod(fixtures.RedirectReviewSourceTests.source)
    WIRE = fixtures.RedirectReviewSourceTests.WIRE
    family = "redirect"
    record_priority = staticmethod(reviews.record_redirect_priority)
    read_priority = staticmethod(reviews.current_redirect_priority)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class RedirectChainPriorityTests(PriorityChecks, TransactionTestCase):
    setUp = fixtures.RedirectChainReviewSourceTests.setUp
    verified = fixtures.RedirectChainReviewSourceTests.verified
    queue = fixtures.RedirectChainReviewSourceTests.queue
    collected = fixtures.RedirectChainReviewSourceTests.collected
    record = fixtures.RedirectChainReviewSourceTests.record
    review_source = fixtures.RedirectChainReviewSourceTests.review_source
    source = staticmethod(fixtures.RedirectChainReviewSourceTests.source)
    family = "redirect_chain"
    record_priority = staticmethod(reviews.record_redirect_chain_priority)
    read_priority = staticmethod(reviews.current_redirect_chain_priority)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/csv"}))
class OrdinaryPriorityDigestTests(TransactionTestCase):  # artifact admission must precede any outer transaction
    setUp = ordinary_fixtures.FindingEvidenceTests.setUp

    def test_ordinary_review_stays_blank_and_cannot_claim_a_passive_digest(self):
        from .findings import record_csv_findings, review_finding
        finding = record_csv_findings(project=self.project, actor=self.owner, connection=self.connection, import_id=self.run.pk)[0][0]
        review = review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=0,
            priority="low", estimated_effort="unknown", business_relevance="unknown", reason="Ordinary genuine source")
        self.assertEqual(review.passive_source_sha256, "")
        with self.assertRaises(ValidationError): Opportunity(project=self.project, actor=self.owner, finding=finding,
            revision=2, passive_source_sha256="a" * 64, review_reason="False passive attribution").full_clean()
