from copy import deepcopy
import json
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import connection, transaction
from django.test import override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from tenancy.models import Project
from . import passive_header_candidate_source as source
from . import passive_header_collection as collector
from . import test_passive_header_collection as fixtures
from .models import JobCancellation, JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class CurrentHeaderCandidateTests(TransactionTestCase):
    setUp = fixtures.PassiveHeaderCollectionTests.setUp
    verified = fixtures.PassiveHeaderCollectionTests.verified
    queue = fixtures.PassiveHeaderCollectionTests.queue
    transport = fixtures.PassiveHeaderCollectionTests.transport

    def collected(self):
        job = self.queue()
        self.assertTrue(collector.execute_passive_header_collection(job.pk, fetcher=self.transport()))
        job.refresh_from_db()
        return job

    def read(self, job, **changes):
        return source.current_header_candidates(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_genuine_original_read_only_private_source_preserves_dates_binding_and_fresh_ownership(self):
        job = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            report = self.read(job)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        self.assertEqual((report["job_id"], report["source_current"]), (job.pk, True))
        self.assertEqual(report["binding"], job.config_snapshot["binding"])
        self.assertEqual(report["collection"], collector.read_passive_header_observation(
            project=self.project, actor=self.owner, job_id=job.pk)["collection"])
        original = deepcopy(report)
        report["collection"]["evidence"]["headers"]["server"] = "present_nonempty"
        report["binding"]["observations"].append("raw")
        self.assertEqual(self.read(job), original)
        for private in (self.challenge, self.verification.challenge_digest, self.owner.email, "nonce-private", "secret", "private body"):
            self.assertNotIn(private, json.dumps(original))

    def test_invalid_nested_scope_other_family_failed_cancelled_or_corrupt_originals_fail_closed(self):
        job = self.collected()
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://other.example.invalid")
        with self.assertRaises(PermissionDenied): self.read(job, project=other)
        for job_id in (True, 0, -1, 2**53, "1"):
            with self.assertRaises(ValidationError): self.read(job, job_id=job_id)
        for changes in ({"handler": "collect_passive_redirects"}, {"status": "failed"}, {"status": "cancelled"},
            {"output": {}}):
            with transaction.atomic():
                JobRun.objects.filter(pk=job.pk).update(**changes)
                with self.assertRaises((PermissionDenied, ValidationError)): self.read(job)
                transaction.set_rollback(True)
        with transaction.atomic():
            JobCancellation.objects.create(job=job, requested_by=self.owner)
            with self.assertRaises(PermissionDenied): self.read(job)
            transaction.set_rollback(True)
