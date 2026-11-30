from copy import deepcopy
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import json
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from django.contrib import admin
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, close_old_connections, transaction
from django.db.models.deletion import ProtectedError
from django.test import override_settings, RequestFactory, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_header_collection as lifecycle
from . import passive_tls_collection as collector
from . import test_passive_tls_candidates as pure_fixtures
from . import test_passive_tls_collection as fixtures
from . import test_passive_header_findings as header_checks
from . import passive_tls_findings as findings
from .passive_tls_findings import CONFIDENCE, FIELDS, METHOD, tls_finding_values


class TLSFindingRecipeTests(TestCase):
    setUp = pure_fixtures.TLSReviewCandidateTests.setUp
    collection = pure_fixtures.TLSReviewCandidateTests.collection

    def test_exact_two_original_facts_compact_identity_privacy_and_fresh_ownership(self):
        observation = self.collection(datetime(2025, 1, 1, 0, 0, 0, 1, tzinfo=UTC), "TLSv1.1")
        original = deepcopy((observation, self.binding))
        rows = tls_finding_values(job_id=7, binding=self.binding, observation=observation)
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertEqual(set(row), set(FIELDS))
            self.assertEqual((row["source_passive_tls_id"], row["subject"], row["method_version"], row["confidence"]),
                (7, self.binding["origin"], METHOD, CONFIDENCE))
            evidence = row["evidence"]
            self.assertEqual(evidence["source"], "passive_certificate_dates_and_negotiated_tls")
            self.assertEqual((evidence["binding"], evidence["job_id"], evidence["observed_at"]), (self.binding, 7, observation["observed_at"]))
            self.assertEqual(evidence["collection_sha256"], sha256(lifecycle._encode(observation)).hexdigest())
            self.assertEqual(evidence["availability"], {"certificate_dates": "observed", "negotiated_version": "observed"})
            self.assertEqual(row["fingerprint"], sha256(lifecycle._encode([METHOD, row["detector"], evidence])).hexdigest())
            self.assertLessEqual(len(lifecycle._encode(evidence)), 4096)
        self.assertEqual(rows[0]["evidence"]["fact"], {key: observation["evidence"]["certificate_dates"][key]
            for key in ("not_before", "not_after", "position", "remaining_microseconds")})
        self.assertEqual(rows[0]["evidence"]["fact"]["remaining_microseconds"], "-1")
        self.assertEqual(rows[1]["evidence"]["fact"], {"version": "TLSv1.1"})
        self.assertNotEqual(rows[0]["fingerprint"], rows[1]["fingerprint"])
        for private in ("raw_certificate", "serial", "OCSP", "status", "url", "source_current", "priority", "source_passive_header", "secret_bits"):
            self.assertNotIn(private, json.dumps(rows))
        rows[0]["evidence"]["binding"]["observations"].append("raw")
        rows[0]["evidence"]["fact"]["remaining_microseconds"] = "0"
        rows[0]["evidence"]["availability"]["certificate_dates"] = "unavailable"
        self.assertEqual(rows[1]["evidence"]["availability"]["certificate_dates"], "observed")
        self.assertEqual((observation, self.binding), original)
        self.assertEqual(tls_finding_values(job_id=7, binding=self.binding, observation=observation)[0]["evidence"]["fact"]["remaining_microseconds"], "-1")

    def test_inclusive_window_nullable_availability_and_cipher_label_do_not_create_false_recipes(self):
        end = datetime(2025, 1, 1, tzinfo=UTC)
        for observed in (end - timedelta(microseconds=1), end):
            self.assertEqual(tls_finding_values(job_id=7, binding=self.binding, observation=self.collection(observed)), [])
        for dates in (True, False):
            for version in (None, "TLSv1", "TLSv1.1", "TLSv1.2", "TLSv1.3"):
                observation = self.collection(version=version, dates=dates)
                observation["evidence"]["negotiated_tls"]["cipher"] = {"name": "TLSv1", "secret_bits": 256}
                rows = tls_finding_values(job_id=7, binding=self.binding, observation=observation)
                self.assertEqual(len(rows), 1 if version in {"TLSv1", "TLSv1.1"} else 0)
                if rows:
                    self.assertEqual(rows[0]["evidence"]["fact"], {"version": version})
                    self.assertEqual(rows[0]["evidence"]["availability"], {"certificate_dates": "observed" if dates else "unavailable", "negotiated_version": "observed"})

    def test_malformed_original_identity_family_dates_availability_and_parameters_fail_closed(self):
        observation = self.collection()
        for job_id in (True, 0, -1, 2**53, "7"):
            with self.assertRaises(ValidationError): tls_finding_values(job_id=job_id, binding=self.binding, observation=observation)
        for changes in ({"method_version": "passive-resource-source-v1"}, {"project_id": True}, {"collection_permission": 1},
            {"source_digest": "bad"}, {"url": self.binding["origin"] + "/"}, {"origin": "https://foreign.example.invalid"}):
            with self.assertRaises(ValidationError): tls_finding_values(job_id=7, binding={**self.binding, **changes}, observation=observation)
        mutations = (lambda row: row.update(status=200), lambda row: row.update(method="passive-resource-evidence-v1"),
            lambda row: row.update(observed_at="2025-02-30T00:00:00.000000+00:00"),
            lambda row: row["evidence"]["certificate_dates"].update(state="unavailable"),
            lambda row: row["evidence"]["certificate_dates"].update(position="before_reported_window"),
            lambda row: row["evidence"]["certificate_dates"].update(remaining_microseconds="-0"),
            lambda row: row["evidence"]["negotiated_tls"].update(version="SSLv3"),
            lambda row: row["evidence"]["negotiated_tls"]["cipher"].update(protocol="TLSv1"))
        for mutate in mutations:
            bad = deepcopy(observation); mutate(bad)
            with self.assertRaises(ValidationError): tls_finding_values(job_id=7, binding=self.binding, observation=bad)

    def test_maximum_original_origin_safe_ids_and_changed_dates_parameters_bind_distinct_identity(self):
        observation = self.collection(datetime(2025, 1, 1, 0, 0, 0, 1, tzinfo=UTC), "TLSv1")
        origin = "https://" + ".".join(["a" * 63] * 3 + ["b" * 55])
        self.binding["origin"] = origin
        for key in ("actor_id", "organization_id", "project_id", "verification_id"): self.binding[key] = 2**53 - 1
        observation["origin"] = origin; observation["evidence"]["origin"] = origin
        rows = tls_finding_values(job_id=2**53 - 1, binding=self.binding, observation=observation)
        self.assertEqual(len(rows), 2); self.assertEqual(len(rows[0]["subject"]), 255)
        self.assertTrue(all(len(lifecycle._encode(row["evidence"])) <= 4096 for row in rows))
        self.assertNotEqual(rows[0]["fingerprint"], tls_finding_values(job_id=7, binding=self.binding, observation=observation)[0]["fingerprint"])
        changed = deepcopy(observation); changed["evidence"]["negotiated_tls"]["version"] = "TLSv1.1"
        self.assertNotEqual(rows[0]["fingerprint"], tls_finding_values(job_id=2**53 - 1, binding=self.binding, observation=changed)[0]["fingerprint"])


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}))
class OriginalTLSFindingRecipeTests(TransactionTestCase):
    setUp = fixtures.PassiveTLSCollectionTests.setUp
    verified = fixtures.PassiveTLSCollectionTests.verified
    queue = fixtures.PassiveTLSCollectionTests.queue
    transport = fixtures.PassiveTLSCollectionTests.transport

    def test_genuine_original_private_handshake_readback_to_pure_recipe_without_io_or_persistence(self):
        from .models import Finding, JobRun, Opportunity, Recommendation, UsageReservation
        job = self.queue(); fetcher = self.transport(); self.connection.sock.version.return_value = "TLSv1.1"
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); source = collector.read_passive_tls_observation(project=self.project, actor=self.owner, job_id=job.pk)
        original = deepcopy(source)
        with self.assertNumQueries(0), patch.object(lifecycle, "read_project_artifact", side_effect=AssertionError("No I/O")), patch(
            "socket.create_connection", side_effect=AssertionError("No network")):
            rows = tls_finding_values(job_id=job.pk, binding=job.config_snapshot["binding"], observation=source["collection"])
        self.assertEqual(source, original); self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["source_passive_tls_id"], job.pk)
        self.assertEqual(rows[0]["evidence"]["collection_sha256"], job.output["derived_sha256"])
        self.assertEqual(rows[0]["evidence"]["observed_at"], job.output["observed_at"])
        self.assertEqual((Finding.objects.count(), Opportunity.objects.count(), Recommendation.objects.count()), (0, 0, 0))
        self.assertEqual(JobRun.objects.filter(handler=collector.HANDLER).count(), 1)
        self.assertEqual(UsageReservation.objects.filter(job=job).count(), 1)
        for private in (self.challenge, self.verification.challenge_digest, self.owner.email, "private", "protocol"):
            self.assertNotIn(private, json.dumps(rows))
        self.connection.connect.assert_called_once(); self.connection.request.assert_not_called()


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveTLSFindingTests(TransactionTestCase):
    setUp = fixtures.PassiveTLSCollectionTests.setUp
    verified = fixtures.PassiveTLSCollectionTests.verified
    queue = fixtures.PassiveTLSCollectionTests.queue
    transport = fixtures.PassiveTLSCollectionTests.transport

    def collected(self, key="tls-findings", *, version="TLSv1.1", dates="outside"):
        job = self.queue(key); fetcher = self.transport()
        self.connection.sock.version.return_value = version
        if dates == "outside":
            self.connection.sock.getpeercert.side_effect = lambda: {
                "notBefore": "Jan  1 00:00:00 2020 GMT", "notAfter": "Jan  1 00:00:00 2025 GMT"}
        elif dates == "unknown":
            self.connection.sock.getpeercert.side_effect = lambda: {}
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_tls_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db()
        return job

    def record(self, job, **changes):
        return findings.record_tls_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def read(self, job, **changes):
        return findings.current_tls_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    # Same genuine producer-independent authority, rollback and ordinary-consumer checks.
    test_current_authority_scope_cancellation_and_expiry_deny_without_writes = header_checks.PassiveHeaderFindingTests.test_current_authority_scope_cancellation_and_expiry_deny_without_writes

    def test_immutable_same_project_exact_tls_facts_sql_one_source_and_human_denial(self):
        from tenancy.models import Project
        from .models import Finding, JobRun, Opportunity, Recommendation
        job = self.collected(); row = self.record(job)[0]
        with self.assertRaises(ValidationError): row.save()
        with self.assertRaises(ProtectedError): job.delete()
        for change in ({"source_passive_tls": None}, {"source_passive_header_id": job.pk},
            {"source_passive_resource_id": job.pk}, {"source_diagnostics_id": 999999}):
            with transaction.atomic(), self.assertRaises(IntegrityError) as caught: Finding.objects.filter(pk=row.pk).update(**change)
            self.assertIn("jobs_finding_one_source", str(caught.exception))
        recipe = {key: getattr(row, key) for key in FIELDS}
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://other.example.invalid")
        for change in ({"project": other}, {"fingerprint": "a" * 64}, {"detector": "invented"}, {"confidence": "high"},
            {"subject": self.project.canonical_origin + "/"}, {"evidence": {**row.evidence, "status": 200}},
            {"evidence": {**row.evidence, "raw_certificate": "private"}},
            {"evidence": {**row.evidence, "availability": {"certificate_dates": "unavailable", "negotiated_version": "observed"}}}):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                Finding(**{**dict(project=self.project, actor=self.owner), **recipe, **change}).full_clean()
        with self.assertRaises(ValidationError):
            Opportunity.objects.create(project=self.project, finding=row, actor=self.owner, review_reason="Not supported")
        opportunity = Opportunity.objects.bulk_create([Opportunity(project=self.project, finding=row, actor=self.owner, review_reason="Corrupt fixture")])[0]
        with self.assertRaises(ValidationError):
            Recommendation.objects.create(project=self.project, opportunity=opportunity, actor=self.owner, revision=1, draft="Not supported")
        recommendation = Recommendation.objects.bulk_create([Recommendation(project=self.project, opportunity=opportunity, actor=self.owner, revision=1, draft="Corrupt fixture")])[0]
        request = RequestFactory().get("/admin/"); request.user = self.owner
        self.assertFalse(admin.site._registry[Opportunity].get_queryset(request).filter(pk=opportunity.pk).exists())
        self.assertFalse(admin.site._registry[Recommendation].get_queryset(request).filter(pk=recommendation.pk).exists())
        for change in ({"handler": "collect_passive_headers"}, {"handler": "collect_passive_resources"},
            {"handler": "collect_passive_redirects"}, {"status": "failed"}, {"output": {}}):
            with transaction.atomic():
                JobRun.objects.filter(pk=job.pk).update(**change)
                with self.assertRaises(ValidationError): Finding(project=self.project, actor=self.owner, **recipe).full_clean()
                with self.assertRaises((PermissionDenied, ValidationError)): self.read(job)
                transaction.set_rollback(True)

    def test_two_sessions_materialize_one_original_complete_two_fact_set(self):
        from .models import Finding
        job = self.collected(); barrier = Barrier(2)
        def record_once():
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                return [row.pk for row in self.record(job)]
            finally: close_old_connections()
        with ThreadPoolExecutor(max_workers=2) as pool: results = list(pool.map(lambda _: record_once(), range(2)))
        self.assertEqual(results[0], results[1]); self.assertEqual(Finding.objects.filter(source_passive_tls=job).count(), 2)
