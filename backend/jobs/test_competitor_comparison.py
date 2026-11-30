from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as collection
from . import test_competitor_collection as fixtures
from .competitor_comparison import compare_competitor_roots
from .crawling import CrawlScope, SafeFetcher
from .models import JobCancellation


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorComparisonTests(TransactionTestCase):
    setUp = fixtures.CompetitorCollectionTests.setUp
    queue = fixtures.CompetitorCollectionTests.queue
    transport = fixtures.CompetitorCollectionTests.transport

    def collected(self, key, body=b"<title>First</title><h1>Selected</h1>", **changes):
        job = self.queue(key, **changes)
        documents = []
        for document, kind in ((b"User-agent: *\nDisallow:\n", "text/plain"), (body, "text/html; charset=utf-8")):
            _, conn, *_ = self.transport(document, fields=f"Content-Length: {len(document)}\r\nContent-Type: {kind}\r\n".encode())
            documents.append(conn)
        fetcher = SafeFetcher(CrawlScope(frozenset({"competitor.example.invalid"}), kind="competitor"),
            resolver=lambda *args: ["93.184.216.34"], connection_factory=lambda *args: documents.pop(0), max_redirects=0, timeout=8, max_bytes=131072)
        with patch("socket.create_connection", side_effect=AssertionError("No actual egress")):
            self.assertTrue(collection.execute_competitor_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); self.assertEqual(job.status, "succeeded", job.error_category)
        connection.queries_log.clear()
        return job

    def compare(self, before, after, **changes):
        return compare_competitor_roots(**{**dict(project=self.project, actor=self.owner,
            previous_job_id=before.pk, current_job_id=after.pk), **changes})

    def test_first_original_cancellation_during_last_second_source_read_withholds_whole_private_pair(self):
        before = self.collected("last-source-before"); after = self.collected("last-source-after")
        source, reader = collection._read_source, collection.read_competitor_observation
        done, injected = set(), [False]
        def private_read(**kwargs):
            result = reader(**kwargs); done.add(kwargs["job_id"]); return result
        def final_source(job, *args, **kwargs):
            result = source(job, *args, **kwargs)
            if done == {before.pk, after.pk} and job.pk == after.pk and not injected[0]:
                JobCancellation.objects.create(job=before, requested_by=self.owner)
                injected[0] = True
            return result
        denied = False
        with patch.object(collection, "read_competitor_observation", side_effect=private_read), patch.object(collection, "_read_source", side_effect=final_source):
            try: self.compare(before, after, actor=self.admin)
            except PermissionDenied: denied = True
        self.assertTrue(injected[0])
        self.assertTrue(denied, "Final second-source read cancelled the first original, yet its private pair escaped.")
