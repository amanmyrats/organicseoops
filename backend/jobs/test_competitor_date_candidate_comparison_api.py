
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_dates_comparison_api as fixtures, test_competitor_comparison_api as boundary_fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "date-candidate-pair-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorDateCandidateComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorDatesComparisonApiTests.setUp
    queue = fixtures.CompetitorDatesComparisonApiTests.queue
    transport = fixtures.CompetitorDatesComparisonApiTests.transport
    collected = fixtures.CompetitorDatesComparisonApiTests.collected

    def pair(self):
        before, after = fixtures.CompetitorDatesComparisonApiTests.pair(self)
        self.base = self.base.replace("comparison/", "candidates/comparison/")
        return before, after

    test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials = boundary_fixtures.CompetitorComparisonApiTests.test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials
