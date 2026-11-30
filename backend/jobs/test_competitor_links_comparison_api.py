
from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_comparison_api as api_fixtures
from . import test_competitor_links_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-links-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorLinksComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorLinksComparisonTests.setUp
    queue = fixtures.CompetitorLinksComparisonTests.queue
    transport = fixtures.CompetitorLinksComparisonTests.transport
    collected = fixtures.CompetitorLinksComparisonTests.collected

    def pair(self):
        cache.clear()
        before = self.collected("api-links-pair-before")
        after = self.collected("api-links-pair-after", b'<a href="//external.example.invalid/one">One</a><a href="//external.example.invalid/two">Two</a>')
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-links-roots/comparison/"
        self.query = f"?previous_job_id={before.pk}&current_job_id={after.pk}"
        self.client.force_login(self.owner)
        return before, after

    test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials = api_fixtures.CompetitorComparisonApiTests.test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials
