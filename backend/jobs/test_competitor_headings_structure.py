from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as lifecycle, competitor_headings_structure as structure
from . import competitor_reference_structure as kernel, competitor_page_headings_collection as elements
from . import test_competitor_page_headings_collection as fixtures
from .crawling import CrawlScope


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorHeadingsStructureTests(TransactionTestCase):
    setUp = fixtures.CompetitorPageHeadingsCollectionTests.setUp
    transport = fixtures.CompetitorPageHeadingsCollectionTests.transport
    fetcher = fixtures.CompetitorPageHeadingsCollectionTests.fetcher
    HTML = fixtures.CompetitorPageHeadingsCollectionTests.HTML

    def collected(self, path, body, key, origin=None):
        selected_origin = origin or self.data["origin"]
        with patch("socket.create_connection", side_effect=AssertionError("No actual site")):
            job = elements.queue_competitor_page_headings_collection(project=self.project, actor=self.owner,
                data={**self.data, "origin": selected_origin, "url": selected_origin + path}, idempotency_key=key)
            fetcher = self.fetcher(body=body)
            if origin: fetcher.scope = CrawlScope.for_project(self.project, competitor_origin=selected_origin)
            self.assertTrue(elements.execute_competitor_page_headings_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); self.assertEqual(job.status, "succeeded", job.error_category)
        return job

    def pair(self):
        return (self.collected("/selected/a", b'<h1>First</h1><h2>Same</h2><h2>Same</h2><p>private-contact@example.invalid</p>', "elements-a"),
            self.collected("/selected/b", b'<h6>' + b'x' * 81 + b'</h6>', "elements-b"))

    def read(self, first, second, actor=None):
        return structure.read_competitor_headings_structure(project=self.project, actor=actor or self.admin,
            first_job_id=first.pk, second_job_id=second.pk)

    def test_closed_packet_cap_and_actual_private_integrity_loss_withhold(self):
        first, second = self.pair()
        with patch.object(kernel, "MAX_RESULT_BYTES", 1), self.assertRaises(ValidationError): self.read(first, second)
        reader = lifecycle.read_project_artifact
        with patch.object(lifecycle, "read_project_artifact", side_effect=lambda **kwargs: reader(**kwargs) + b" "), self.assertRaises(ValidationError):
            self.read(first, second)
        self.assertLessEqual(len(lifecycle._encode(self.read(first, second))), structure.MAX_RESULT_BYTES)
