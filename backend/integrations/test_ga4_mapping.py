from datetime import timedelta
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TestCase, override_settings
from django.utils import timezone

from tenancy.models import AuditEvent, ProjectOriginVerification
from tenancy.services import create_organization, create_project
from .ga4_mapping import active_mapping, confirm_mapping, conversion_context, revoke_mapping, stream_matches
from .ga4_mapping_models import ATTESTATION
from .ga4_oauth import SCOPE, encrypt_ga4_refresh_token
from .models import GA4OAuthGrant, IntegrationConnection


@override_settings(GOOGLE_ANALYTICS_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class GA4StreamMappingTests(TestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("ga4-mapping@example.test", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, primary=True, verified=True)
        self.organization = create_organization(user=self.owner, name="GA4 mapping fixture")
        self.project = create_project(organization=self.organization, user=self.owner, name="GA4 mapping",
            canonical_origin="https://report.example")
        self.origin = self.project.canonical_origin
        self.grant = GA4OAuthGrant.objects.create(organization=self.organization, project=self.project, actor=self.owner,
            encrypted_refresh_token=encrypt_ga4_refresh_token("REFRESH_SECRET"), scope=SCOPE, property_id="12345",
            selected_origins=[self.origin], state=GA4OAuthGrant.State.ACTIVE, verified_at=timezone.now())
        self.connection = IntegrationConnection.objects.create(project=self.project, provider="google_analytics_4",
            external_property_id="12345", credential_reference=self.grant.credential_reference,
            capabilities=["api_sync", "landing_metrics"], available_dimensions=["hostname", "landing_page"],
            source_semantics="ga4_landing_pages", source_semantics_version="ga4-data-v1", timezone="Europe/Istanbul", currency="USD")
        self.verification = ProjectOriginVerification.objects.create(organization=self.organization, project=self.project,
            origin=self.origin, challenge_digest="b" * 64, state=ProjectOriginVerification.State.VERIFIED, verified_at=timezone.now())
        reauth = patch("integrations.ga4_mapping._recent_authentication")
        reauth.start()
        self.addCleanup(reauth.stop)

    def confirm(self, **changes):
        return confirm_mapping(**{**dict(request=object(), project=self.project, actor=self.owner,
            connection_id=self.connection.pk, stream_id="987654", origin=self.origin, attestation=ATTESTATION), **changes})

    def test_confirmation_requires_exact_attestation_selected_verified_https_origin(self):
        for changes in ({"attestation": "yes"}, {"stream_id": "G-ABC"}, {"connection_id": self.connection.pk + 99}):
            with self.subTest(changes=changes), self.assertRaises((ValidationError, PermissionDenied)):
                self.confirm(**changes)
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state=ProjectOriginVerification.State.REVOKED, revoked_at=timezone.now())
        with self.assertRaises(ValidationError):
            self.confirm()
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state=ProjectOriginVerification.State.VERIFIED, revoked_at=None)
        mapping = self.confirm()
        self.assertEqual((mapping.stream_id, mapping.origin, mapping.state), ("987654", self.origin, "active"))
        self.assertTrue(AuditEvent.objects.filter(details__kind="ga4_stream_mapping_confirmed").exists())
        with self.assertRaises(ValidationError):  # one active mapping per stream/origin
            self.confirm()

    def test_reauthentication_is_required(self):
        from tenancy.services import _recent_authentication
        with patch("integrations.ga4_mapping._recent_authentication", wraps=_recent_authentication), \
                self.assertRaises(PermissionDenied):
            self.confirm(request=None)

    def test_mapping_stops_attributing_after_revocation_or_lost_verification(self):
        mapping = self.confirm()
        self.assertEqual(active_mapping(self.connection, self.origin), mapping)
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state=ProjectOriginVerification.State.REVOKED, revoked_at=timezone.now())
        self.assertIsNone(active_mapping(self.connection, self.origin))
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state=ProjectOriginVerification.State.VERIFIED, revoked_at=None)
        with self.assertRaises(ValidationError):
            revoke_mapping(project=self.project, actor=self.owner, mapping_id=mapping.pk, expected_revision=mapping.revision + 1)
        revoked = revoke_mapping(project=self.project, actor=self.owner, mapping_id=mapping.pk,
            expected_revision=mapping.revision, reason="stream_serves_other_hosts")
        self.assertEqual(revoked.state, "revoked")
        self.assertIsNone(active_mapping(self.connection, self.origin))
        self.assertEqual(self.confirm().state, "active")  # a fresh confirmation is possible after revocation

    def test_stream_match_requires_web_stream_with_mapped_default_uri(self):
        mapping = self.confirm()
        stream = {"name": "properties/12345/dataStreams/987654", "type": "WEB_DATA_STREAM",
                  "webStreamData": {"defaultUri": "https://report.example"}}
        self.assertTrue(stream_matches({"dataStreams": [stream]}, mapping))
        self.assertFalse(stream_matches({"dataStreams": [{**stream, "type": "ANDROID_APP_DATA_STREAM"}]}, mapping))
        self.assertFalse(stream_matches({"dataStreams": [{**stream, "webStreamData": {"defaultUri": "http://report.example"}}]}, mapping))
        self.assertFalse(stream_matches(None, mapping))

    def test_conversion_context_is_a_labelled_gap_without_mapping_or_complete_days(self):
        today = timezone.now().date()
        self.assertEqual(conversion_context(project=self.project, page_url=self.origin + "/pricing", start=today, end=today),
            {"state": "unavailable_no_owner_confirmed_stream_mapping"})
        self.assertEqual(conversion_context(project=self.project, page_url=self.origin + "/pricing",
            start=today - timedelta(days=200), end=today), {"state": "unavailable_window_outside_bounds"})
        self.confirm()
        context = conversion_context(project=self.project, page_url=self.origin + "/pricing", start=today - timedelta(days=2), end=today)
        self.assertEqual((context["state"], context["days_expected"], context["days_available"]), ("incomplete_mapped_ga4_days", 3, 0))

    def mapped_day(self, mapping, day, rows):
        from jobs.models import JobRun, JobStatus
        from jobs.services import create_job
        from .ga4_mapping import mapping_reference
        from .models import GA4LandingPageSnapshot
        job = create_job(project=self.project, actor=self.owner, handler="sync_ga4_landing",
            input_snapshot={"connection_id": self.connection.pk, "grant_id": self.grant.pk, "day": day.isoformat(),
                            "hostname": "report.example", "report_kind": "all_channels"},
            config_snapshot={"grant_revision": self.grant.revision, "property_id": "12345", "origin": self.origin,
                             "currency": "USD", "timezone": "Europe/Istanbul", "stream_mapping": mapping_reference(mapping)})
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED)
        return GA4LandingPageSnapshot.objects.create(project=self.project, connection=self.connection, grant=self.grant, job=job,
            property_id="12345", hostname="report.example", day=day, offset=0, report_kind="all_channels",
            result={"property_id": "12345", "day": day.isoformat(), "offset": 0, "report_kind": "all_channels",
                    "timezone": "Europe/Istanbul", "currency": "USD", "rows": rows})

    def test_conversion_candidates_need_complete_mapped_days_and_never_claim_breakage(self):
        from jobs.ga4_findings import ga4_finding_current, record_ga4_conversion_findings
        mapping = self.confirm()
        today = timezone.now().date()
        first, second = today - timedelta(days=3), today - timedelta(days=2)
        rows = [{"path": "/pricing", "sessions": 40, "key_events": 0}, {"path": "/ok", "sessions": 90, "key_events": 2}]
        self.mapped_day(mapping, first, rows)
        with self.assertRaises(ValidationError):  # second day missing
            record_ga4_conversion_findings(project=self.project, actor=self.owner, connection_id=self.connection.pk,
                date_start=first.isoformat(), date_end=second.isoformat())
        self.mapped_day(mapping, second, rows)
        findings = record_ga4_conversion_findings(project=self.project, actor=self.owner, connection_id=self.connection.pk,
            date_start=first.isoformat(), date_end=second.isoformat())
        self.assertEqual([finding.subject for finding in findings], [self.origin + "/pricing"])
        evidence = findings[0].evidence
        self.assertEqual((evidence["sessions"], evidence["interpretation"]), (80, "review_candidate_not_proof_of_broken_conversion_or_value"))
        self.assertTrue(ga4_finding_current(project=self.project, finding=findings[0]))
        revoke_mapping(project=self.project, actor=self.owner, mapping_id=mapping.pk, expected_revision=mapping.revision)
        self.assertFalse(ga4_finding_current(project=self.project, finding=findings[0]))

    def test_sync_status_landing_rows_follow_the_path_scope_and_default_scope_is_unchanged(self):
        from django.test import Client
        from tenancy.models import ProjectConfiguration
        mapping = self.confirm()
        rows = [{"hostname": "report.example", "path": "/blog/a", "sessions": 9, "key_events": "1", "total_revenue": "0"},
                {"hostname": "report.example", "path": "/blogger", "sessions": 8, "key_events": "0", "total_revenue": "0"},
                {"hostname": "report.example", "path": "/blog", "sessions": 7, "key_events": "0", "total_revenue": "0"}]
        snapshot = self.mapped_day(mapping, timezone.now().date() - timedelta(days=3), rows)
        stored = dict(snapshot.result)
        browser = Client()
        browser.force_login(self.owner)
        url = (f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}"
               f"/analytics/sources/{self.connection.pk}/sync/status/")
        body = browser.get(url).json()
        self.assertEqual(body["pages"][0]["result"], stored)  # default scope: the stored result as is
        self.assertEqual({key: body["scope"][key] for key in ("mode", "applied", "rows_outside_scope", "state")},
                         {"mode": "domain", "applied": False, "rows_outside_scope": 0, "state": "valid"})
        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={
            "scope_mode": "path", "scope_path": "/blog"})
        body = browser.get(url).json()
        result = body["pages"][0]["result"]
        self.assertEqual([row["path"] for row in result["rows"]], ["/blog/a", "/blog"])
        self.assertEqual({key: value for key, value in result.items() if key != "rows"},
                         {key: value for key, value in stored.items() if key != "rows"})
        self.assertEqual((body["scope"]["applied"], body["scope"]["rows_outside_scope"], body["scope"]["applies_to"]),
                         (True, 1, ["pages.result.rows"]))
        snapshot.refresh_from_db()
        self.assertEqual(snapshot.result, stored)  # stored evidence never changes
        # An unreadable stored scope withholds the rows; it never serves them unfiltered.
        with patch("tenancy.project_scope.ProjectScope.for_project", side_effect=ValidationError("invalid")):
            body = browser.get(url).json()
        self.assertEqual((body["pages"][0]["result"]["rows"], body["scope"]["state"], body["scope"]["applied"]),
                         ([], "invalid_scope_rows_withheld", True))

    def test_conversion_candidates_follow_the_path_scope_before_the_cut(self):
        from jobs.ga4_findings import MAX_FINDINGS, record_ga4_conversion_findings
        from tenancy.models import ProjectConfiguration
        mapping = self.confirm()
        day = timezone.now().date() - timedelta(days=3)
        # More out-of-scope candidates than the cut, each with more sessions than the one in-scope candidate.
        rows = [{"path": f"/shop/{index}", "sessions": 500 + index, "key_events": 0} for index in range(MAX_FINDINGS + 5)]
        self.mapped_day(mapping, day, [*rows, {"path": "/blog/guide", "sessions": 60, "key_events": 0}])
        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={
            "scope_mode": "path", "scope_path": "/blog"})
        record = lambda: record_ga4_conversion_findings(project=self.project, actor=self.owner,
            connection_id=self.connection.pk, date_start=day.isoformat(), date_end=day.isoformat())
        with patch("tenancy.project_scope.ProjectScope.for_project", side_effect=ValidationError("invalid")):
            self.assertEqual(record(), [])  # an unreadable scope records nothing
        findings = record()
        self.assertEqual([finding.subject for finding in findings], [self.origin + "/blog/guide"])
        self.assertEqual(findings[0].evidence["sessions"], 60)
        ProjectConfiguration.objects.filter(project=self.project).update(scope_mode="domain", scope_path="")
        widened = record()  # a wider scope records the others; the stored in-scope finding replays unchanged
        self.assertEqual(len(widened), MAX_FINDINGS)
        self.assertNotIn(findings[0].pk, [finding.pk for finding in widened])
        ProjectConfiguration.objects.filter(project=self.project).update(scope_mode="path", scope_path="/blog")
        self.assertEqual([finding.pk for finding in record()], [findings[0].pk])
