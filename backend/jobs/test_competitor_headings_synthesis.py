
from django.core.exceptions import ValidationError
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as collection, competitor_headings_synthesis as synthesis
from . import test_competitor_headings_comparison as fixtures


def notes(**changes):
    return {"interpretations": [{"text": "Unverified retained-heading interpretation for human review.",
        "reference": "previous_heading_0", "quote": "Selected", **changes}]}


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorHeadingsSynthesisSourceTests(TransactionTestCase):
    setUp = fixtures.CompetitorHeadingsComparisonTests.setUp
    queue = fixtures.CompetitorHeadingsComparisonTests.queue
    transport = fixtures.CompetitorHeadingsComparisonTests.transport
    collected = fixtures.CompetitorHeadingsComparisonTests.collected

    def source(self, before, after, **changes):
        return synthesis.read_competitor_headings_synthesis_source(**{**dict(project=self.project, actor=self.admin,
            previous_job_id=before.pk, current_job_id=after.pk, ai_processing_permission=True), **changes})

    def test_actual_indexed_original_order_duplicate_text_and_exact_full_deterministic_citations(self):
        before = self.collected("heading-index-before", b"<h1>Selected</h1><h2>Distinct</h2><h2>Selected</h2>")
        after = self.collected("heading-index-after", b"<h2>Later</h2><h1></h1><h3>Selected</h3>")
        pair = self.source(before, after)["comparison"]
        for reference, quote in (("previous_heading_0", "Selected"), ("previous_heading_1", "Distinct"), ("previous_heading_2", "Selected"),
            ("current_heading_0", "Later"), ("current_heading_2", "Selected"), ("headings_changed", "true"),
            ("count_deltas", collection._encode(pair["count_deltas"]).decode()), ("body_changed", "true")):
            value = notes(reference=reference, quote=quote, text="<script>untrusted interpretation</script>")
            saved = synthesis.validate_headings_interpretations(value, pair); self.assertEqual(saved, value)
            saved["interpretations"][0]["text"] = "Edited"; self.assertNotEqual(saved, value)
        for reference, quote in (("previous_heading_1", "Selected"), ("current_heading_1", "missing"), ("previous_heading_3", "Selected"),
            ("previous_heading_00", "Selected"), ("previous_heading_-1", "Selected"), ("previous_heading_10", "Selected"),
            ("previous_title", "Selected"), ("count_deltas", '"h1":0'), ("body_changed", "1")):
            with self.assertRaises(ValidationError): synthesis.validate_headings_interpretations(notes(reference=reference, quote=quote), pair)

