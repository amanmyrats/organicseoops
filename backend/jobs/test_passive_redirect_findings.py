from copy import deepcopy
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from hashlib import sha256
import json
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.db import close_old_connections
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_header_collection as lifecycle
from . import passive_redirect_collection as collector
from . import test_passive_redirect_candidates as pure_fixtures
from . import test_passive_redirect_collection as fixtures
from . import test_passive_header_findings as header_checks
from . import test_passive_redirect_candidate_source as source_checks
from . import passive_redirect_findings as findings
from .models import Finding, JobRun, Opportunity, Recommendation, UsageReservation
from .passive_redirect_findings import CONFIDENCE, FIELDS, METHOD, redirect_finding_values


class RedirectFindingRecipeTests(TestCase):
    setUp = pure_fixtures.RedirectReviewCandidateTests.setUp
    collection = pure_fixtures.RedirectReviewCandidateTests.collection

    def test_exact_original_http_fact_compact_identity_privacy_and_fresh_ownership(self):
        for status in (200, 201, 300, 301, 302, 303, 304, 307, 308, 404, 599):
            observation = self.collection(status); original = deepcopy((observation, self.binding))
            rows = redirect_finding_values(job_id=7, binding=self.binding, observation=observation)
            self.assertEqual(len(rows), 1); row = rows[0]; evidence = row["evidence"]
            self.assertEqual(set(row), set(FIELDS))
            self.assertEqual((row["source_passive_redirect_id"], row["subject"], row["method_version"], row["confidence"]),
                (7, self.binding["url"], METHOD, CONFIDENCE))
            self.assertEqual(set(evidence), {"source", "job_id", "binding", "collection_sha256", "observed_at", "status",
                "availability", "fact", "coverage", "interpretation"})
            self.assertEqual(evidence["source"], "passive_first_response_location")
            self.assertEqual((evidence["binding"], evidence["job_id"], evidence["observed_at"], evidence["status"]),
                (self.binding, 7, observation["observed_at"], status))
            self.assertEqual(evidence["availability"], {"target_metadata": "observed"})
            self.assertEqual(evidence["fact"], {"response_status": status, "redirect_status": status in {301, 302, 303, 307, 308},
                "location_state": "single_classified", "target_scheme": "http", "same_origin": False})
            self.assertEqual(evidence["collection_sha256"], sha256(lifecycle._encode(observation)).hexdigest())
            self.assertEqual(row["fingerprint"], sha256(lifecycle._encode([METHOD, row["detector"], evidence])).hexdigest())
            self.assertLessEqual(len(lifecycle._encode(evidence)), 4096)
            for private in ("private.invalid", "secret=value", "raw_location", "target_url", "raw_body", "source_current", "priority", "source_passive_tls"):
                self.assertNotIn(private, json.dumps(rows))
            evidence["binding"]["observations"].append("raw"); evidence["fact"]["target_scheme"] = "https"
            evidence["availability"]["target_metadata"] = "unavailable"
            self.assertEqual((observation, self.binding), original)
            self.assertEqual(redirect_finding_values(job_id=7, binding=self.binding, observation=observation)[0]["fingerprint"], row["fingerprint"])

    def test_unknown_null_and_classified_https_empty_never_create_secure_or_false_recipes(self):
        for fields in (b"", b"Location: \t\r\n", b"Location: /one\r\nLocation: /two\r\n", b"Location: javascript:private\r\n",
            b"Location: /relative?secret=value\r\n", b"Location: https://foreign.invalid/\r\n"):
            self.assertEqual(redirect_finding_values(job_id=7, binding=self.binding, observation=self.collection(fields=fields)), [])

    def test_malformed_job_binding_family_original_date_status_classification_null_fail_closed(self):
        observation = self.collection()
        for job_id in (True, 0, -1, 2**53, "7"):
            with self.assertRaises(ValidationError): redirect_finding_values(job_id=job_id, binding=self.binding, observation=observation)
        for changes in ({"method_version": "passive-resource-source-v1"}, {"project_id": True}, {"collection_permission": 1},
            {"source_digest": "bad"}, {"url": self.binding["url"] + "/other"}, {"origin": "https://foreign.invalid"}, {"observations": ["response_headers"]}):
            with self.assertRaises(ValidationError): redirect_finding_values(job_id=7, binding={**self.binding, **changes}, observation=observation)
        mutations = (lambda row: row.update(status=True), lambda row: row.update(status="302"), lambda row: row.update(status=199),
            lambda row: row.update(method="passive-resource-evidence-v1"), lambda row: row.update(raw_location="private"),
            lambda row: row.update(observed_at="2025-02-30T00:00:00.000000+00:00"), lambda row: row["evidence"].update(observed_at=self.binding["verified_at"]),
            lambda row: row["evidence"]["response_location"].update(redirect_status=1),
            lambda row: row["evidence"]["response_location"].update(response_status=200),
            lambda row: row["evidence"]["response_location"].update(same_origin=True),
            lambda row: row["evidence"]["response_location"].update(same_origin=0),
            lambda row: row["evidence"]["response_location"].update(target_scheme=None),
            lambda row: row["evidence"]["response_location"].update(location_state="single_unclassified"))
        for mutate in mutations:
            bad = deepcopy(observation); mutate(bad)
            with self.assertRaises(ValidationError): redirect_finding_values(job_id=7, binding=self.binding, observation=bad)

    def test_safe_maximum_url_ids_bound_and_original_identity_changes(self):
        observation = self.collection(); url = self.binding["origin"] + "/" + "a" * (1023 - len(self.binding["origin"]))
        self.binding["url"] = url; observation["url"] = url
        for key in ("actor_id", "organization_id", "project_id", "verification_id"): self.binding[key] = 2**53 - 1
        row = redirect_finding_values(job_id=2**53 - 1, binding=self.binding, observation=observation)[0]
        self.assertEqual(len(row["subject"]), 1024); self.assertLessEqual(len(lifecycle._encode(row["evidence"])), 4096)
        self.assertNotEqual(row["fingerprint"], redirect_finding_values(job_id=7, binding=self.binding, observation=observation)[0]["fingerprint"])
        observed = datetime.fromisoformat(observation["observed_at"])
        changed = deepcopy(observation); changed["observed_at"] = changed["evidence"]["observed_at"] = (observed - timedelta(microseconds=1)).isoformat(timespec="microseconds")
        self.assertNotEqual(row["fingerprint"], redirect_finding_values(job_id=2**53 - 1, binding=self.binding, observation=changed)[0]["fingerprint"])
        changed = deepcopy(observation); changed["status"] = changed["evidence"]["response_location"]["response_status"] = 200
        changed["evidence"]["response_location"]["redirect_status"] = False
        self.assertNotEqual(row["fingerprint"], redirect_finding_values(job_id=2**53 - 1, binding=self.binding, observation=changed)[0]["fingerprint"])


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class OriginalRedirectFindingRecipeTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectCollectionTests.setUp
    verified = fixtures.PassiveRedirectCollectionTests.verified
    queue = fixtures.PassiveRedirectCollectionTests.queue
    transport = fixtures.PassiveRedirectCollectionTests.transport
    WIRE = fixtures.PassiveRedirectCollectionTests.WIRE

    def test_genuine_original_private_first_response_readback_to_pure_recipe_without_io_or_persistence(self):
        job = self.queue(); fetcher = self.transport(wire=self.WIRE)
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_redirect_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); source = collector.read_passive_redirect_observation(project=self.project, actor=self.owner, job_id=job.pk)
        original = deepcopy(source)
        with self.assertNumQueries(0), patch.object(lifecycle, "read_project_artifact", side_effect=AssertionError("No I/O")), patch(
            "socket.create_connection", side_effect=AssertionError("No network")):
            rows = redirect_finding_values(job_id=job.pk, binding=job.config_snapshot["binding"], observation=source["collection"])
        self.assertEqual(source, original); self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["source_passive_redirect_id"], job.pk)
        self.assertEqual(rows[0]["evidence"]["collection_sha256"], job.output["derived_sha256"])
        self.assertEqual(rows[0]["evidence"]["observed_at"], job.output["observed_at"])
        self.assertEqual((Finding.objects.count(), Opportunity.objects.count(), Recommendation.objects.count()), (0, 0, 0))
        self.assertEqual(JobRun.objects.filter(handler=collector.HANDLER).count(), 1)
        self.assertEqual(UsageReservation.objects.filter(job=job).count(), 1)
        for private in (self.challenge, self.verification.challenge_digest, self.owner.email, "private", "secret=value", "raw_location"):
            self.assertNotIn(private, json.dumps(rows))
        self.connection.request.assert_called_once()


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveRedirectFindingTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectCollectionTests.setUp
    verified = fixtures.PassiveRedirectCollectionTests.verified
    queue = fixtures.PassiveRedirectCollectionTests.queue
    transport = fixtures.PassiveRedirectCollectionTests.transport
    WIRE = fixtures.PassiveRedirectCollectionTests.WIRE
    collected = source_checks.CurrentRedirectCandidateTests.collected

    def record(self, job, **changes):
        return findings.record_redirect_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def read(self, job, **changes):
        return findings.current_redirect_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    # Genuine producer-independent authority, rollback and ordinary-consumer checks.
    test_current_authority_scope_cancellation_and_expiry_deny_without_writes = header_checks.PassiveHeaderFindingTests.test_current_authority_scope_cancellation_and_expiry_deny_without_writes

    def test_two_sessions_materialize_one_original_single_fact_set(self):
        job = self.collected(); barrier = Barrier(2)
        def record_once():
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                return [row.pk for row in self.record(job)]
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool: results = list(pool.map(lambda _: record_once(), range(2)))
        self.assertEqual(results[0], results[1]); self.assertEqual(Finding.objects.filter(source_passive_redirect=job).count(), 1)
