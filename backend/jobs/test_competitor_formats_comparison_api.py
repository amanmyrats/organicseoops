
from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_comparison_api as api_fixtures
from . import test_competitor_formats_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-formats-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorFormatsComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorFormatsComparisonTests.setUp
    queue = fixtures.CompetitorFormatsComparisonTests.queue
    transport = fixtures.CompetitorFormatsComparisonTests.transport
    collected = fixtures.CompetitorFormatsComparisonTests.collected

    def pair(self):
        cache.clear()
        before = self.collected("api-elements-pair-before")
        after = self.collected("api-elements-pair-after", b"<p>x</p><p>y</p><img/><audio></audio>")
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-page-formats/comparison/"
        self.query = f"?previous_job_id={before.pk}&current_job_id={after.pk}"
        self.client.force_login(self.owner)
        return before, after

    test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials = api_fixtures.CompetitorComparisonApiTests.test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials
