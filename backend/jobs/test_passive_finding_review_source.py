from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_finding_review_source as source
from . import passive_header_collection as lifecycle
from . import test_passive_header_findings as header_fixtures
from . import test_passive_resource_findings as resource_fixtures
from . import test_passive_tls_findings as tls_fixtures
from . import test_passive_redirect_findings as redirect_fixtures
from . import test_passive_redirect_chain_persistence as chain_fixtures
from .models import Finding, Opportunity


class ReviewSourceChecks:
    def review_source(self, job, finding, **changes):
        return self.source(**{**dict(project=self.project, actor=self.owner, job_id=job.pk, finding_id=finding.pk), **changes})

    def test_successful_observation_without_materialized_fact_is_not_reviewable(self):
        job = self.collected()
        with patch.object(lifecycle, "read_project_artifact", side_effect=AssertionError("No I/O for absent fact")):
            with self.assertRaises(PermissionDenied):
                self.source(project=self.project, actor=self.owner, job_id=job.pk, finding_id=2**53 - 1)
        self.assertFalse(Finding.objects.exists()); self.assertFalse(Opportunity.objects.exists())


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class HeaderReviewSourceTests(ReviewSourceChecks, TransactionTestCase):
    setUp = header_fixtures.PassiveHeaderFindingTests.setUp
    verified = header_fixtures.PassiveHeaderFindingTests.verified
    queue = header_fixtures.PassiveHeaderFindingTests.queue
    transport = header_fixtures.PassiveHeaderFindingTests.transport
    collected = header_fixtures.PassiveHeaderFindingTests.collected
    record = header_fixtures.PassiveHeaderFindingTests.record
    read = header_fixtures.PassiveHeaderFindingTests.read
    source = staticmethod(source.current_header_review_source)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class ResourceReviewSourceTests(ReviewSourceChecks, TransactionTestCase):
    setUp = resource_fixtures.PassiveResourceFindingTests.setUp
    verified = resource_fixtures.PassiveResourceFindingTests.verified
    queue = resource_fixtures.PassiveResourceFindingTests.queue
    transport = resource_fixtures.PassiveResourceFindingTests.transport
    collected = resource_fixtures.PassiveResourceFindingTests.collected
    record = resource_fixtures.PassiveResourceFindingTests.record
    read = resource_fixtures.PassiveResourceFindingTests.read
    source = staticmethod(source.current_resource_review_source)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class TLSReviewSourceTests(ReviewSourceChecks, TransactionTestCase):
    setUp = tls_fixtures.PassiveTLSFindingTests.setUp
    verified = tls_fixtures.PassiveTLSFindingTests.verified
    queue = tls_fixtures.PassiveTLSFindingTests.queue
    transport = tls_fixtures.PassiveTLSFindingTests.transport
    collected = tls_fixtures.PassiveTLSFindingTests.collected
    record = tls_fixtures.PassiveTLSFindingTests.record
    read = tls_fixtures.PassiveTLSFindingTests.read
    source = staticmethod(source.current_tls_review_source)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class RedirectReviewSourceTests(ReviewSourceChecks, TransactionTestCase):
    setUp = redirect_fixtures.PassiveRedirectFindingTests.setUp
    verified = redirect_fixtures.PassiveRedirectFindingTests.verified
    queue = redirect_fixtures.PassiveRedirectFindingTests.queue
    transport = redirect_fixtures.PassiveRedirectFindingTests.transport
    collected = redirect_fixtures.PassiveRedirectFindingTests.collected
    record = redirect_fixtures.PassiveRedirectFindingTests.record
    read = redirect_fixtures.PassiveRedirectFindingTests.read
    WIRE = redirect_fixtures.PassiveRedirectFindingTests.WIRE
    source = staticmethod(source.current_redirect_review_source)


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class RedirectChainReviewSourceTests(ReviewSourceChecks, TransactionTestCase):
    def setUp(self):
        chain_fixtures.PassiveRedirectChainFindingTests.setUp(self)
        self.verification = self.https_verification
    verified = chain_fixtures.PassiveRedirectChainFindingTests.verified
    queue = chain_fixtures.PassiveRedirectChainFindingTests.queue
    collected = chain_fixtures.PassiveRedirectChainFindingTests.collected
    record = chain_fixtures.PassiveRedirectChainFindingTests.record
    read = chain_fixtures.PassiveRedirectChainFindingTests.read
    source = staticmethod(source.current_redirect_chain_review_source)
