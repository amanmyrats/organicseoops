from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import read_project_artifact
from . import competitor_collection as lifecycle, competitor_date_candidate_source as source
from . import competitor_page_dates_collection as collection, test_competitor_page_dates_collection as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CurrentDateCandidateTests(TransactionTestCase):
    setUp = fixtures.CompetitorPageDatesCollectionTests.setUp
    queue = fixtures.CompetitorPageDatesCollectionTests.queue
    transport = fixtures.CompetitorPageDatesCollectionTests.transport
    fetcher = fixtures.CompetitorPageDatesCollectionTests.fetcher
    revoke = fixtures.CompetitorPageDatesCollectionTests.revoke
    HTML = fixtures.CompetitorPageDatesCollectionTests.HTML

    def collected(self, key="candidate", body=None):
        job = self.queue(key)
        self.assertTrue(collection.execute_competitor_page_dates_collection(job.pk,
            fetcher=self.fetcher(**({"body": body} if body is not None else {}))))
        job.refresh_from_db()
        return job

    def read(self, job, **changes):
        return source.current_date_candidates(**{**dict(project=self.project, actor=self.admin, job_id=job.pk), **changes})

    def test_closed_size_and_actual_corrupt_original_private_bytes_are_withheld(self):
        job = self.collected()
        with patch.object(source, "MAX_RESULT_BYTES", 10), self.assertRaises(ValidationError): self.read(job)
        original = read_project_artifact
        def corrupted(**kwargs):
            self.assertTrue(original(**kwargs))
            return b"{}"
        with patch.object(lifecycle, "read_project_artifact", side_effect=corrupted), self.assertRaises(ValidationError): self.read(job)
        self.assertEqual(self.read(job)["job_id"], job.pk)
