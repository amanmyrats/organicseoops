from unittest.mock import patch
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import ProjectConfiguration
from . import competitor_page_headings_collection as headings
from . import competitor_topics_comparison as comparison
from . import test_competitor_collection as root_fixtures, test_competitor_topics_job as fixtures
from .crawling import CrawlScope
from .models import Artifact, JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorTopicsComparisonTests(TransactionTestCase):
    setUp = fixtures.CompetitorTopicsJobTests.setUp
    queue = fixtures.CompetitorTopicsJobTests.queue
    transport = fixtures.CompetitorTopicsJobTests.transport
    input_data = fixtures.CompetitorTopicsJobTests.input_data
    queued = fixtures.CompetitorTopicsJobTests.queued
    response = fixtures.CompetitorTopicsJobTests.response
    execute = fixtures.CompetitorTopicsJobTests.execute

    def pair(self, *, second_origin=None, same_uri=False, first_labels=None, second_labels=None):
        self.pair_count = getattr(self, "pair_count", 0) + 1
        origin = self.data["origin"]
        origins = [origin] if not second_origin else [origin, second_origin]
        ProjectConfiguration.objects.filter(project=self.project).update(competitor_origins=origins)
        sources, jobs = [], []
        for index, selected_origin in enumerate((origin, second_origin or origin)):
            url = selected_origin + ("/selected/a" if not index or same_uri else "/selected/b")
            source = self.queue(f"labels-source-{self.pair_count}-{index}", data={**self.data, "origin": selected_origin, "url": url})
            fetcher = root_fixtures.CompetitorCollectionTests.fetcher(self,
                body=b'<h1>Selected</h1><h2>Selected</h2><p>private-contact@example.invalid</p>')
            fetcher.scope = CrawlScope(frozenset({urlsplit(selected_origin).hostname}), kind="competitor")
            with patch("socket.create_connection", side_effect=AssertionError("No actual source egress")):
                self.assertTrue(headings.execute_competitor_page_headings_collection(source.pk, fetcher=fetcher))
            source.refresh_from_db(); self.assertEqual(source.status, "succeeded", source.error_category)
            job = self.queued(source, key=f"labels-job-{self.pair_count}-{index}")
            labels = (first_labels or ["Topic", "Topic", "topic", "İlk", "Only first"]) if not index else (second_labels or ["Topic", "Only second", "I\u0307lk"])
            def request(*, checkpoint, **kwargs):
                checkpoint()
                return self.response({"topics": [{"label": label, "reference": "heading_0", "quote": "Selected"} for label in labels]})
            self.assertTrue(self.execute(job, request)); self.assertEqual(job.status, "succeeded", job.error_category)
            sources.append(source); jobs.append(job)
        return sources, jobs

    def compare(self, jobs, **changes):
        return comparison.compare_competitor_topic_labels(**{**dict(project=self.project, actor=self.owner,
            first_job_id=jobs[0].pk, second_job_id=jobs[1].pk), **changes})

    def test_actual_private_corruption_missing_or_unavailable_result_and_closed_packet_cap_withhold(self):
        sources, jobs = self.pair()
        empty = self.queued(sources[0], key="empty-label-result")
        self.assertTrue(self.execute(empty, lambda **kwargs: self.response({"topics": []})))
        self.assertEqual(empty.status, "failed"); self.assertEqual(empty.output, {})
        with self.assertRaises(PermissionDenied): self.compare([empty, jobs[1]])
        with patch.object(comparison, "MAX_RESULT_BYTES", 1), self.assertRaises(ValidationError): self.compare(jobs)
        with transaction.atomic():
            Artifact.objects.filter(job=jobs[0]).update(size_bytes=1)
            with self.assertRaises(ValidationError): self.compare(jobs)
            transaction.set_rollback(True)
        for job in (jobs[0], sources[0]):
            with transaction.atomic():
                JobRun.objects.filter(pk=job.pk).update(status="failed")
                with self.assertRaises((PermissionDenied, ValidationError)): self.compare(jobs)
                transaction.set_rollback(True)
