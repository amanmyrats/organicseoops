from copy import deepcopy
import json
from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import passive_header_collection as lifecycle
from . import passive_redirect_collection as collector
from . import passive_redirect_candidate_source as source
from . import test_passive_redirect_collection as fixtures
from .models import Finding


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class CurrentRedirectCandidateTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectCollectionTests.setUp
    verified = fixtures.PassiveRedirectCollectionTests.verified
    queue = fixtures.PassiveRedirectCollectionTests.queue
    transport = fixtures.PassiveRedirectCollectionTests.transport
    WIRE = fixtures.PassiveRedirectCollectionTests.WIRE

    def collected(self, key="redirect-candidates", *, wire=None):
        job = self.queue(key); fetcher = self.transport(wire=self.WIRE if wire is None else wire)
        with patch("socket.create_connection", side_effect=AssertionError("No real network")):
            self.assertTrue(collector.execute_passive_redirect_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db()
        return job

    def read(self, job, **changes):
        return source.current_redirect_candidates(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_genuine_private_current_read_is_read_only_original_fresh_and_never_follows_or_reconnects(self):
        job = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            report = self.read(job)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        self.assertEqual((report["job_id"], report["source_current"]), (job.pk, True))
        self.assertEqual(report["binding"], job.config_snapshot["binding"])
        self.assertEqual(report["collection"], collector.read_passive_redirect_observation(project=self.project, actor=self.owner, job_id=job.pk)["collection"])
        original = deepcopy(report)
        report["binding"]["observations"].append("raw"); report["candidates"][0]["evidence"]["target_scheme"] = "changed"
        self.assertEqual(self.read(job), original)
        for private in (self.challenge, self.verification.challenge_digest, self.owner.email, "private.invalid", "secret=value", "target_url"):
            self.assertNotIn(private, json.dumps(original))
        self.assertEqual(Finding.objects.count(), 0); self.connection.request.assert_called_once()
        with patch.object(lifecycle, "read_project_artifact", side_effect=AssertionError("No I/O for missing job")):
            with self.assertRaises(PermissionDenied): self.read(job, job_id=job.pk + 1000)
