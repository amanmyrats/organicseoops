from copy import deepcopy
from datetime import timedelta
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import Organization, OrganizationMembership, OrganizationTrial, Project, ProjectOriginVerification
from . import passive_header_collection as collector
from . import passive_header_findings as findings
from . import test_passive_header_collection as fixtures
from .models import Finding, JobCancellation, JobRun, Opportunity
from .usage import UsageLimitError


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveHeaderFindingTests(TransactionTestCase):
    setUp = fixtures.PassiveHeaderCollectionTests.setUp
    verified = fixtures.PassiveHeaderCollectionTests.verified
    queue = fixtures.PassiveHeaderCollectionTests.queue
    transport = fixtures.PassiveHeaderCollectionTests.transport

    def collected(self, key="header-findings", wire=None):
        job = self.queue(key)
        self.assertTrue(collector.execute_passive_header_collection(job.pk, fetcher=self.transport(wire=wire)))
        job.refresh_from_db()
        return job

    def record(self, job, **changes):
        return findings.record_header_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def read(self, job, **changes):
        return findings.current_header_findings(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_empty_facts_remain_no_materialization_not_secure_and_maximum_url_recipes_fit(self):
        from .passive_header_candidates import SECURITY_HEADERS
        wire = b"HTTP/1.1 200 OK\r\n" + b"".join(name.encode() + b": present\r\n" for name in SECURITY_HEADERS) + b"\r\n"
        job = self.collected(wire=wire)
        self.assertEqual(self.record(job), [])
        self.assertEqual(self.read(job)["findings"], [])
        self.assertFalse(Finding.objects.exists())
        binding = deepcopy(job.config_snapshot["binding"])
        binding["url"] = binding["origin"] + "/" + "x" * (1024 - len(binding["origin"]) - 1)
        observation = {key: value for key, value in job.output.items() if key not in {"artifact_id", "derived_sha256"}}
        observation["url"] = binding["url"]
        observation["evidence"]["headers"]["content-security-policy"] = "absent"
        with self.assertNumQueries(0):
            recipes = findings.header_finding_values(job_id=job.pk, binding=binding, observation=observation)
        self.assertEqual(len(recipes), 1)
        self.assertLessEqual(len(collector._encode(recipes[0]["evidence"])), 4096)

    def test_immutable_model_exact_source_fact_identity_and_sql_one_source_constraints(self):
        job = self.collected()
        row = self.record(job)[0]
        with self.assertRaises(ValidationError): row.save()
        with transaction.atomic(), self.assertRaises(IntegrityError) as caught:
            Finding.objects.filter(pk=row.pk).update(source_passive_header=None)
        self.assertIn("jobs_finding_one_source", str(caught.exception))
        with transaction.atomic(), self.assertRaises(IntegrityError) as caught:
            Finding.objects.filter(pk=row.pk).update(source_diagnostics_id=999999)
        self.assertIn("jobs_finding_one_source", str(caught.exception))
        recipe = {key: getattr(row, key) for key in findings.FIELDS}
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://other.example.invalid")
        for change in ({"project": other}, {"fingerprint": "a" * 64}, {"detector": "invented"},
            {"confidence": "high"}, {"evidence": {**row.evidence, "status": True}},
            {"evidence": {**row.evidence, "raw_headers": "private"}}):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                Finding(**{**dict(project=self.project, actor=self.owner), **recipe, **change}).full_clean()
        cookie = next(row for row in self.record(job) if "flag" in row.evidence["fact"])
        bad = {key: getattr(cookie, key) for key in findings.FIELDS}
        bad["evidence"] = {**cookie.evidence, "fact": {**cookie.evidence["fact"], "count": True}}
        with self.assertRaises(ValidationError): Finding(project=self.project, actor=self.owner, **bad).full_clean()
        with self.assertRaises(ValidationError):
            Opportunity.objects.create(project=self.project, finding=row, actor=self.owner, review_reason="Not supported")
        with transaction.atomic():
            JobRun.objects.filter(pk=job.pk).update(handler="collect_passive_redirects")
            with self.assertRaises(ValidationError): Finding(project=self.project, actor=self.owner, **recipe).full_clean()
            transaction.set_rollback(True)

    def test_current_authority_scope_cancellation_and_expiry_deny_without_writes(self):
        job = self.collected()
        for actor in (self.member, self.outsider):
            with self.assertRaises(PermissionDenied): self.record(job, actor=actor)
        for value in (True, 0, -1, 2**53, "1"):
            with self.assertRaises(ValidationError): self.record(job, job_id=value)
        changes = (
            lambda: ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state="revoked", revoked_at=timezone.now()),
            lambda: JobCancellation.objects.create(job=job, requested_by=self.owner),
            lambda: Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True),
            lambda: OrganizationTrial.objects.filter(organization=self.organization).update(
                started_at=timezone.now() - timedelta(days=31), ends_at=timezone.now() - timedelta(days=1)))
        for change in changes:
            with transaction.atomic():
                change()
                with self.assertRaises((PermissionDenied, ValidationError, UsageLimitError)): self.record(job)
                self.assertFalse(Finding.objects.exists())
                transaction.set_rollback(True)

    def test_complete_row_validation_checks_each_distinct_materializer_once_per_pass(self):
        job = self.collected(); rows = self.record(job)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")
        Finding.objects.filter(pk=rows[-1].pk).update(actor=self.member)
        observation = {key: value for key, value in job.output.items() if key not in {"artifact_id", "derived_sha256"}}
        recipes = findings.header_finding_values(job_id=job.pk, binding=job.config_snapshot["binding"], observation=observation)
        with patch.object(collector, "_read_source", wraps=collector._read_source) as authority:
            findings._validate_rows(findings._rows(self.project, job.pk), recipes, self.project, job.pk)
        self.assertEqual([call.args[2].pk for call in authority.call_args_list], [self.owner.pk, self.member.pk])
        # A later pass must not reuse the earlier authorization result.
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="viewer")
        with self.assertRaises(PermissionDenied):
            findings._validate_rows(findings._rows(self.project, job.pk), recipes, self.project, job.pk)
