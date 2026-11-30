from copy import deepcopy
import json
from unittest.mock import patch

from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import passive_resource_collection as collector
from . import passive_resource_candidate_source as source
from . import test_passive_resource_collection as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class CurrentResourceCandidateTests(TransactionTestCase):
    setUp = fixtures.PassiveResourceCollectionTests.setUp
    verified = fixtures.PassiveResourceCollectionTests.verified
    queue = fixtures.PassiveResourceCollectionTests.queue
    transport = fixtures.PassiveResourceCollectionTests.transport

    def collected(self, key="resource-candidates", body=None):
        job = self.queue(key)
        self.assertTrue(collector.execute_passive_resource_collection(job.pk, fetcher=self.transport(body=body)))
        job.refresh_from_db()
        return job

    def read(self, job, **changes):
        return source.current_resource_candidates(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_genuine_private_current_read_preserves_originals_is_read_only_and_owns_fresh_facts(self):
        job = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            report = self.read(job)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        self.assertEqual((report["job_id"], report["source_current"]), (job.pk, True))
        self.assertEqual(report["binding"], job.config_snapshot["binding"])
        self.assertEqual(report["collection"], collector.read_passive_resource_observation(project=self.project, actor=self.owner, job_id=job.pk)["collection"])
        original = deepcopy(report)
        report["binding"]["observations"].append("raw")
        report["candidates"][0]["evidence"]["counts"]["http_absolute"] = 0
        self.assertEqual(self.read(job), original)
        for private in (self.challenge, self.verification.challenge_digest, self.owner.email, "secret", "private.invalid"):
            self.assertNotIn(private, json.dumps(original))
        self.connection.request.assert_called_once()
