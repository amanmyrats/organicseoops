
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_date_candidate_comparison as source
from . import test_competitor_dates_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorDateCandidateComparisonTests(TransactionTestCase):
    setUp = fixtures.CompetitorDatesComparisonTests.setUp
    queue = fixtures.CompetitorDatesComparisonTests.queue
    transport = fixtures.CompetitorDatesComparisonTests.transport
    collected = fixtures.CompetitorDatesComparisonTests.collected

    def compare(self, before, after, **changes):
        return source.compare_competitor_date_candidates(**{**dict(project=self.project, actor=self.admin,
            previous_job_id=before.pk, current_job_id=after.pk), **changes})

    def body(self, declarations):
        return ''.join(f'<meta property="article:{prop}_time" content="{value}">' for prop, value in declarations).encode()

    def test_negative_and_large_exact_microsecond_strings_and_calendar_gaps_do_not_use_observation_gaps(self):
        before = self.collected("large-before", self.body([("published", "9999-12-31T23:59:59.999999Z"), ("modified", "2024-03-01")]))
        after = self.collected("large-after", self.body([("published", "0001-01-01T00:00:00Z"), ("modified", "2024-02-28")]))
        rows = self.compare(before, after)["declaration_pair_candidates"]
        self.assertEqual(rows[0]["utc_microsecond_delta"], "-315537897599999999")
        self.assertEqual(rows[1]["calendar_day_delta"], -2)
        self.assertTrue(int(rows[0]["utc_microsecond_delta"]) < -(2**53))
