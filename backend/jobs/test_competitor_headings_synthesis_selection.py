
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_headings_synthesis_selection as selection
from . import test_competitor_synthesis_selection as model_fixtures, test_competitor_headings_comparison as heading_fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorHeadingsSynthesisSelectionTests(TransactionTestCase):
    queue = heading_fixtures.CompetitorHeadingsComparisonTests.queue
    transport = heading_fixtures.CompetitorHeadingsComparisonTests.transport
    collected = heading_fixtures.CompetitorHeadingsComparisonTests.collected
    input_data = model_fixtures.CompetitorSynthesisSelectionTests.input_data

    def setUp(self):
        model_fixtures.CompetitorSynthesisSelectionTests.setUp(self)
        self.root_data = dict(self.data)
        self.data = {**self.data, "url": self.data["origin"] + "/selected/article"}

    def select(self, before, after, **changes):
        return selection.selection_snapshot(self.project, self.admin, self.input_data(before, after, **changes))

    test_first_original_cancellation_during_last_second_source_read_withholds_model_selection = model_fixtures.CompetitorSynthesisSelectionTests.test_first_original_cancellation_during_last_second_source_read_withholds_model_selection
