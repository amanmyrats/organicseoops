from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import competitor_synthesis as synthesis
from . import test_competitor_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorSynthesisSourceTests(TransactionTestCase):
    setUp = fixtures.CompetitorComparisonTests.setUp
    queue = fixtures.CompetitorComparisonTests.queue
    transport = fixtures.CompetitorComparisonTests.transport
    collected = fixtures.CompetitorComparisonTests.collected

    def source(self, before, after, **changes):
        return synthesis.read_competitor_synthesis_source(**{**dict(project=self.project, actor=self.admin,
            previous_job_id=before.pk, current_job_id=after.pk, ai_processing_permission=True), **changes})

    def test_actual_current_source_to_untrusted_interpretation_reference_boundary_is_read_only_and_not_fact_approval(self):
        before = self.collected("notes-before"); after = self.collected("notes-after", b"<title>Second</title><h2>New</h2>")
        source = self.source(before, after)
        value = {"interpretations": [{"text": "Human review needed; this note is not an approved fact.",
            "reference": "current_title", "quote": "Second"}]}
        with patch("providers.adapters.create_response", side_effect=AssertionError("No provider")), CaptureQueriesContext(connection) as queries:
            result = synthesis.validate_interpretations(value, source["comparison"])
        self.assertEqual(result, value)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        value["interpretations"][0]["quote"] = "Title from another project"
        with self.assertRaises(ValidationError): synthesis.validate_interpretations(value, source["comparison"])
