from cryptography.fernet import Fernet

from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_comparison_api as api_fixtures
from . import test_competitor_lab_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False, PERFORMANCE_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), GOOGLE_PERFORMANCE_API_KEY="",
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-lighthouse-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorLabComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorLabComparisonTests.setUp
    queue = fixtures.CompetitorLabComparisonTests.queue
    transport = fixtures.CompetitorLabComparisonTests.transport
    collected = fixtures.CompetitorLabComparisonTests.collected
    fetcher = fixtures.CompetitorLabComparisonTests.fetcher
    payload = fixtures.CompetitorLabComparisonTests.payload
    revoke = fixtures.CompetitorLabComparisonTests.revoke

    def pair(self):
        cache.clear()
        before = self.collected("api-page-pair-before")
        payload = self.payload(); payload["lighthouseResult"]["categories"]["performance"]["score"] = 0.5
        after = self.collected("api-page-pair-after", payload)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-lighthouse/comparison/"
        self.query = f"?previous_job_id={before.pk}&current_job_id={after.pk}"
        self.client.force_login(self.owner)
        return before, after

    test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials = api_fixtures.CompetitorComparisonApiTests.test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials
