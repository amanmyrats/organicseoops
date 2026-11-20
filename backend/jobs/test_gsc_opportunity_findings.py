import json
from datetime import timedelta
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.test import TransactionTestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from integrations.google_tokens import GoogleTokens, SCOPE
from integrations.models import GoogleOAuthGrant, IntegrationConnection
from integrations.search_console_sync import execute_search_console_sync, queue_search_console_sync
from integrations.services import create_connection
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .action_review import _opportunity_source
from .findings import review_finding
from .gsc_opportunity_findings import METHOD, gsc_finding_current
from .models import Finding

ORIGIN = "https://opportunity.example"


@override_settings(STORAGES=TEST_STORAGES, GOOGLE_OAUTH_CLIENT_ID="fixture-client",
                   GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                   GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class GscOpportunityFindingTests(TransactionTestCase):
    def setUp(self):
        cache.clear()
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        users = get_user_model().objects
        self.owner = users.create_user("gscf-owner@example.com", password="test-password")
        self.viewer = users.create_user("gscf-viewer@example.com", password="test-password")
        self.outsider = users.create_user("gscf-outsider@example.com", password="test-password")
        for user in (self.owner, self.viewer, self.outsider):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="GSC finding org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="GSC finding site",
                                      canonical_origin=ORIGIN)
        self.connection = self.connect(self.project, self.owner, ORIGIN + "/")
        self.grant = self.grant_for(self.project, self.owner, self.connection)
        self.end = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=4)
        self.synced = 0

    @staticmethod
    def connect(project, user, property_id):
        return create_connection(
            project=project, user=user, provider="google_search_console", external_property_id=property_id,
            capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles")

    @staticmethod
    def grant_for(project, user, connection):
        grant = GoogleOAuthGrant.objects.create(
            organization=project.organization, project=project, actor=user, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=connection.external_property_id,
            selected_site_url=connection.external_property_id)
        connection.credential_reference = grant.credential_reference
        connection.save()
        return grant

    def sync(self, day, rows):
        self.synced += 1
        job = queue_search_console_sync(project=self.project, actor=self.owner, connection=self.connection,
                                        grant=self.grant, day=day, dimensions=["page"],
                                        idempotency_key=f"gscf-{self.synced}")
        refresh = lambda **kwargs: GoogleTokens("fixture-access", None, timezone.now() + timedelta(minutes=20))
        site = lambda **kwargs: {"siteUrl": ORIGIN + "/", "permissionLevel": "siteOwner"}
        answer = [{"keys": [f"{ORIGIN}/{name}"], "clicks": clicks, "impressions": impressions,
                   "ctr": clicks / impressions, "position": position} for name, clicks, impressions, position in rows]
        self.assertTrue(execute_search_console_sync(job.pk, refresh=refresh, verify_site=site,
            query=lambda **kwargs: {"responseAggregationType": "byPage", "rows": answer}))

    def sync_two_windows(self):
        days = [self.end - timedelta(days=offset) for offset in range(14)]
        current = [(f"fine-{index}", 10, 100, 6) for index in range(4)] + [("weak", 1, 100, 6), ("drop", 3, 100, 6)]
        previous = [("drop", 10, 100, 4)]
        for day in days[:7]:
            self.sync(day, current)
        for day in days[7:]:
            self.sync(day, previous)
        return days

    def url(self, connection=None, project=None):
        return reverse("project-gsc-opportunity-findings",
                       args=[self.organization.pk, (project or self.project).pk, (connection or self.connection).pk])

    def post(self, kind, name, days=7, **extra):
        body = {"kind": kind, "key": f"{ORIGIN}/{name}", "days": days, **extra}
        return self.client.post(self.url(), json.dumps(body), content_type="application/json")

    def test_owner_records_each_kind_from_the_stored_row_and_a_replay_is_the_same_finding(self):
        days = self.sync_two_windows()
        self.client.force_login(self.owner)
        fruit = self.post("low_hanging_fruit", "weak")
        self.assertEqual(fruit.status_code, 201, fruit.content)
        self.assertEqual(fruit.json()["status"], "recorded_candidate_evidence_not_prioritized")
        finding = Finding.objects.get(pk=fruit.json()["finding_id"])
        self.assertEqual((finding.project_id, finding.method_version, finding.detector, finding.subject),
                         (self.project.pk, METHOD, "gsc_api_low_hanging_fruit_page", f"{ORIGIN}/weak"))
        self.assertIsNotNone(finding.source_api_page_id)
        self.assertEqual(finding.source_api_page.day, days[0])
        evidence = finding.evidence
        self.assertEqual((evidence["clicks"], evidence["impressions"], evidence["ctr"], evidence["position"],
                          evidence["exact"], evidence["window_days"]), (7, 700, "0.010000", "6.00", True, 7))
        self.assertEqual((evidence["first_day"], evidence["last_day"], evidence["days_with_report"],
                          evidence["snapshot_id"], evidence["property"]),
                         (days[6].isoformat(), days[0].isoformat(), 7, finding.source_api_page_id, self.connection.external_property_id))
        self.assertEqual(evidence["interpretation"], "title_meta_review_candidate_not_proven_cause_or_value")
        outlier = self.post("ctr_outlier", "weak")
        self.assertEqual(outlier.status_code, 201, outlier.content)
        outlier_finding = Finding.objects.get(pk=outlier.json()["finding_id"])
        self.assertEqual(outlier_finding.detector, "gsc_api_ctr_below_own_median_page")
        self.assertEqual((outlier_finding.evidence["baseline_ctr"], outlier_finding.evidence["clicks_below_baseline"],
                          outlier_finding.evidence["bucket"]), ("0.100000", "63.0", "4-10"))
        decay = self.post("content_decay", "drop")
        self.assertEqual(decay.status_code, 201, decay.content)
        decay_finding = Finding.objects.get(pk=decay.json()["finding_id"])
        self.assertEqual(decay_finding.detector, "gsc_api_clicks_decay_page")
        self.assertEqual((decay_finding.evidence["clicks_lost"], decay_finding.evidence["clicks_change_pct"],
                          decay_finding.evidence["previous"]["clicks"], decay_finding.evidence["current"]["clicks"],
                          decay_finding.evidence["previous_window"]),
                         (49, "-70.0", 70, 21, {"start": days[13].isoformat(), "end": days[7].isoformat()}))
        self.assertEqual(len({fruit.json()["finding_id"], outlier.json()["finding_id"], decay.json()["finding_id"]}), 3)
        before = Finding.objects.count()
        replay = self.post("low_hanging_fruit", "weak")
        self.assertEqual((replay.status_code, replay.json()["finding_id"]), (201, fruit.json()["finding_id"]))
        self.assertEqual(Finding.objects.count(), before)
        # The 28-day window is incomplete, so nothing is recorded for it.
        self.assertEqual(self.post("low_hanging_fruit", "weak", days=28).status_code, 409)
        self.assertEqual(Finding.objects.count(), before)

    def test_only_current_opportunity_rows_are_recorded_and_the_caller_cannot_supply_numbers(self):
        self.sync_two_windows()
        self.client.force_login(self.owner)
        # A listed page that is not a candidate of that kind, an unknown page and the wrong shapes are all refused.
        for kind, name in (("content_decay", "weak"), ("content_decay", "fine-0"), ("ctr_outlier", "fine-0"),
                           ("low_hanging_fruit", "never-listed")):
            self.assertEqual(self.post(kind, name).status_code, 409, (kind, name))
        self.assertEqual(self.post("content_decay", "drop", days=14).status_code, 409)
        self.assertEqual(self.post("unknown_kind", "weak").status_code, 409)
        # An unhashable kind is refused as a validation error, never a server error.
        self.assertEqual(self.post([], "weak").status_code, 409)
        self.assertEqual(self.post({}, "weak").status_code, 409)
        self.assertEqual(self.post("low_hanging_fruit", "weak", clicks=999).status_code, 409)
        other_origin = self.client.post(self.url(), json.dumps({"kind": "low_hanging_fruit", "days": 7,
            "key": "https://other.example/weak"}), content_type="application/json")
        self.assertEqual(other_origin.status_code, 409)
        self.assertEqual(Finding.objects.count(), 0)

    def test_an_incomplete_window_records_nothing_and_roles_and_tenants_are_enforced(self):
        for day in [self.end - timedelta(days=offset) for offset in range(6)]:
            self.sync(day, [("weak", 1, 200, 6)])
        self.client.force_login(self.owner)
        self.assertEqual(self.post("low_hanging_fruit", "weak").status_code, 409)
        self.sync(self.end - timedelta(days=6), [("weak", 1, 200, 6)])
        self.client.force_login(self.viewer)
        self.assertEqual(self.post("low_hanging_fruit", "weak").status_code, 403)
        self.client.force_login(self.outsider)
        self.assertEqual(self.post("low_hanging_fruit", "weak").status_code, 404)
        other_org = create_organization(user=self.outsider, name="Other GSC finding org")
        other_project = create_project(organization=other_org, user=self.outsider, name="Other site",
                                       canonical_origin="https://other-opportunity.example")
        other_connection = self.connect(other_project, self.outsider, "https://other-opportunity.example/")
        self.client.force_login(self.owner)
        foreign = self.client.post(self.url(connection=other_connection), json.dumps(
            {"kind": "low_hanging_fruit", "days": 7, "key": f"{ORIGIN}/weak"}), content_type="application/json")
        self.assertEqual(foreign.status_code, 404)
        self.client.logout()
        anonymous = self.client.post(self.url(), json.dumps({"kind": "low_hanging_fruit", "days": 7,
            "key": f"{ORIGIN}/weak"}), content_type="application/json")
        self.assertEqual(anonymous.status_code, 401)
        self.client.force_login(self.owner)
        self.assertEqual(self.post("low_hanging_fruit", "weak").status_code, 201)
        self.assertEqual(Finding.objects.filter(project=other_project).count(), 0)

    def test_the_finding_is_listed_reviewable_and_a_valid_action_source_until_its_source_changes(self):
        self.sync_two_windows()
        self.client.force_login(self.owner)
        finding = Finding.objects.get(pk=self.post("ctr_outlier", "weak").json()["finding_id"])
        listed = self.client.get(reverse("project-findings", args=[self.organization.pk, self.project.pk])).json()
        row = next(item for item in listed["findings"] if item["id"] == finding.pk)
        self.assertEqual((row["source_api_page_id"], row["source_current"], row["method_version"]),
                         (finding.source_api_page_id, True, METHOD))
        opportunity = review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=0,
                                     priority="medium", estimated_effort="small", business_relevance="medium",
                                     reason="Rewrite the title and meta description.")
        review, urls = _opportunity_source(self.project, self.owner, opportunity.pk, "refresh", "")
        self.assertEqual((review.pk, urls), (opportunity.pk, [f"{ORIGIN}/weak"]))
        self.assertTrue(gsc_finding_current(project=self.project, finding=finding))
        IntegrationConnection.objects.filter(pk=self.connection.pk).update(state=IntegrationConnection.State.DISCONNECTED)
        finding = Finding.objects.get(pk=finding.pk)
        self.assertFalse(gsc_finding_current(project=self.project, finding=finding))
        with self.assertRaises(ValidationError):
            _opportunity_source(self.project, self.owner, opportunity.pk, "refresh", "")
        with self.assertRaises(ValidationError):
            review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=1,
                           priority="high", estimated_effort="small", business_relevance="medium", reason="Again.")
        stale = self.client.get(reverse("project-findings", args=[self.organization.pk, self.project.pk])).json()
        self.assertFalse(next(item for item in stale["findings"] if item["id"] == finding.pk)["source_current"])
