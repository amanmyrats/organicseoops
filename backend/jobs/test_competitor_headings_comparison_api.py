
from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_comparison_api as api_fixtures
from . import test_competitor_headings_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-headings-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorHeadingsComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorHeadingsComparisonTests.setUp
    queue = fixtures.CompetitorHeadingsComparisonTests.queue
    transport = fixtures.CompetitorHeadingsComparisonTests.transport
    collected = fixtures.CompetitorHeadingsComparisonTests.collected

    def pair(self):
        cache.clear()
        before = self.collected("api-page-pair-before")
        after = self.collected("api-page-pair-after", b"<title>Different</title><h2>Other</h2>")
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-page-headings/comparison/"
        self.query = f"?previous_job_id={before.pk}&current_job_id={after.pk}"
        self.client.force_login(self.owner)
        return before, after

    test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials = api_fixtures.CompetitorComparisonApiTests.test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials
