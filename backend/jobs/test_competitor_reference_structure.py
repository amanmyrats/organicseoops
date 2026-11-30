from unittest.mock import patch

from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_page_destinations_collection as references
from . import competitor_reference_structure as structure
from . import test_competitor_page_destinations_collection as fixtures
from .crawling import CrawlScope


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorReferenceStructureTests(TransactionTestCase):
    setUp = fixtures.CompetitorPageDestinationsCollectionTests.setUp
    transport = fixtures.CompetitorPageDestinationsCollectionTests.transport
    fetcher = fixtures.CompetitorPageDestinationsCollectionTests.fetcher
    HTML = fixtures.CompetitorPageDestinationsCollectionTests.HTML

    def collected(self, path, body, key, origin=None):
        selected_origin = origin or self.data["origin"]
        with patch("socket.create_connection", side_effect=AssertionError("No actual site")):
            job = references.queue_competitor_page_destinations_collection(project=self.project, actor=self.owner,
                data={**self.data, "origin": selected_origin, "url": selected_origin + path}, idempotency_key=key)
            fetcher = self.fetcher(body=body)
            if origin: fetcher.scope = CrawlScope.for_project(self.project, competitor_origin=selected_origin)
            self.assertTrue(references.execute_competitor_page_destinations_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); self.assertEqual(job.status, "succeeded", job.error_category)
        return job

    def pair(self):
        return (self.collected("/selected/a", b'<a href="/selected/b">B</a><a href="/selected/b">Again</a>'
            b'<a href="/selected/b/">Trailing slash</a><a href="/selected/%62">Encoded</a>', "structure-a"),
            self.collected("/selected/b", b'<a href="/selected/a">A</a>', "structure-b"))

    def read(self, first, second, actor=None):
        return structure.read_competitor_reference_structure(project=self.project, actor=actor or self.admin,
            first_job_id=first.pk, second_job_id=second.pk)

    def test_original_empty_row_is_zero_unavailable_row_null_without_target_health_or_global_graph(self):
        first = self.collected("/selected/empty", b"<p>Empty</p>", "structure-empty")
        second = self.collected("/selected/unavailable", b"<title>Unclosed", "structure-unavailable")
        result = self.read(first, second)
        self.assertEqual(result["selected_uri_reference_occurrences"], [[0, 0], [None, None]])
        self.assertEqual([row["collection"]["evidence"]["state"] for row in result["pages"]], ["observed", "unavailable"])
        self.assertIn("not_unique_pages_target_health", result["interpretation"])
