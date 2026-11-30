from unittest.mock import patch

from cryptography.fernet import Fernet
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_lab_collection as collection, competitor_lab_comparison as comparison
from . import test_competitor_lab_collection as fixtures, test_competitor_lab as lab_fixtures
from . import test_competitor_comparison as pair_fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, PERFORMANCE_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), GOOGLE_PERFORMANCE_API_KEY="",
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorLabComparisonTests(TransactionTestCase):
    setUp = fixtures.CompetitorLabCollectionTests.setUp
    queue = fixtures.CompetitorLabCollectionTests.queue
    fetcher = fixtures.CompetitorLabCollectionTests.fetcher
    transport = fixtures.CompetitorLabCollectionTests.transport
    revoke = fixtures.CompetitorLabCollectionTests.revoke

    def collected(self, key, payload=None, **changes):
        job = self.queue(key, **changes)
        original = self.data
        self.data = job.input_snapshot
        try:
            if payload is None:
                self.samples = getattr(self, "samples", 0) + 1
                payload = lab_fixtures.CompetitorLabTests().payload(url=self.data["url"], strategy=self.data["strategy"])
                payload["lighthouseResult"]["fetchTime"] = f"2026-01-01T00:00:{self.samples:02d}Z"
            with patch("socket.create_connection", side_effect=AssertionError("No actual egress")):
                self.assertTrue(collection.execute_competitor_lab_collection(job.pk, fetcher=self.fetcher(payload=payload)))
        finally: self.data = original
        job.refresh_from_db(); self.assertEqual(job.status, "succeeded", job.error_category)
        return job

    def compare(self, before, after, **changes):
        return comparison.compare_competitor_lab(**{**dict(project=self.project, actor=self.owner,
            previous_job_id=before.pk, current_job_id=after.pk), **changes})

    def payload(self):
        payload = lab_fixtures.CompetitorLabTests().payload(url=self.data["url"])
        payload["lighthouseResult"]["fetchTime"] = "2026-01-01T03:00:20+03:00"
        return payload

    test_first_original_cancellation_during_last_second_source_read_withholds_whole_private_pair = pair_fixtures.CompetitorComparisonTests.test_first_original_cancellation_during_last_second_source_read_withholds_whole_private_pair
