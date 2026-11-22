from datetime import datetime, timedelta, timezone as dt_timezone
import json
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from integrations.ga4_mapping_models import ATTESTATION, GA4StreamOriginMapping
from integrations.ga4_oauth import SCOPE as GA4_SCOPE, encrypt_ga4_refresh_token
from integrations.ga4_sync import queue_ga4_landing_sync
from integrations.google_tokens import SCOPE as GSC_SCOPE
from integrations.models import GA4OAuthGrant, GoogleOAuthGrant, IntegrationConnection, normalize_external_property
from integrations.search_console_sync import queue_search_console_sync
from providers.google_app import GoogleOAuthClient
from tenancy.models import MembershipRole, OrganizationMembership, ProjectOriginVerification
from tenancy.services import create_organization, create_project

from .models import JobRun, JobSchedule, UsageReservation
from .usage_forecast import forecast_window, job_estimate, quota_forecast

NOW = datetime(2026, 11, 20, 12, tzinfo=dt_timezone.utc)
CRAWL = {"seeds": [], "page_limit": 7}


class ForecastWindowTests(SimpleTestCase):
    """C22.1a: the run-out projection is a pure function; a date is never invented."""

    def window(self, used, remaining, days=10, window_days=30):
        return forecast_window(used_in_lookback=used, lookback_start=NOW - timedelta(days=days), now=NOW,
                               remaining=remaining, window_end=NOW + timedelta(days=window_days))

    def test_projection_and_reasons(self):
        self.assertEqual(self.window(20, 10), {"reason": None, "daily_burn": "2.00",
                                               "runs_out_at": (NOW + timedelta(days=5)).isoformat()})
        lasts = self.window(20, 100)
        self.assertEqual((lasts["reason"], lasts["runs_out_at"], lasts["projected_units_at_window_end"]),
                         ("lasts_through_window", None, 80))
        self.assertEqual(self.window(0, 10)["reason"], "no_recent_usage")
        self.assertEqual(self.window(0, 10)["runs_out_at"], None)
        short = forecast_window(used_in_lookback=50, lookback_start=NOW - timedelta(hours=23), now=NOW,
                                remaining=1, window_end=NOW + timedelta(days=30))
        self.assertEqual((short["reason"], short["runs_out_at"], short["daily_burn"]),
                         ("less_than_one_day_of_history", None, None))
        exhausted = self.window(20, 0)
        self.assertEqual((exhausted["reason"], exhausted["runs_out_at"]), ("exhausted", NOW.isoformat()))
        # Runs out exactly at the window end counts as lasting through it (the window has ended by then).
        edge = forecast_window(used_in_lookback=10, lookback_start=NOW - timedelta(days=10), now=NOW,
                               remaining=10, window_end=NOW + timedelta(days=10))
        self.assertEqual(edge["reason"], "lasts_through_window")


class UsageForecastApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("usage-owner@example.com", password="test-password")
        self.stranger = users.create_user("usage-stranger@example.com", password="test-password")
        self.viewer = users.create_user("usage-viewer@example.com", password="test-password")
        for user in (self.owner, self.stranger, self.viewer):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Usage org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Usage project",
                                      canonical_origin="https://own.example.com")
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other usage org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/usage/"
        self.estimate_url, self.forecast_url = base + "estimate/", base + "forecast/"
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def post(self, user, body, url=None):
        return self.client_for(user).post(url or self.estimate_url, data=json.dumps(body),
                                          content_type="application/json")

    def reserve(self, units, created_at):
        self.jobs += 1
        job = JobRun.objects.create(organization=self.organization, project=self.project, actor=self.owner,
                                    handler="usage_forecast_fixture", method_version="fixture",
                                    input_snapshot={"fixture": True}, idempotency_key=f"usage-forecast-{self.jobs}")
        reservation = UsageReservation.objects.create(
            job=job, organization=self.organization, project=self.project, provider="crawler",
            period_start=created_at.date().replace(day=1), reserved_units=units)
        UsageReservation.objects.filter(pk=reservation.pk).update(created_at=created_at)
        return reservation

    def test_estimate_reports_units_fit_and_writes_nothing(self):
        counts = (JobRun.objects.count(), UsageReservation.objects.count(), JobSchedule.objects.count())
        response = self.post(self.owner, {"handler": "crawl_site", "input": CRAWL})
        self.assertEqual(response.status_code, 200, response.content)
        estimate = response.json()["estimate"]
        self.assertEqual((estimate["method"], estimate["provider"], estimate["units"], estimate["fits"],
                          estimate["blocked_by"]), ("usage-forecast-v1", "crawler", 7, True, []))
        self.assertEqual((estimate["commercial"]["kind"], estimate["commercial"]["fits"]), ("trial", True))
        self.assertEqual([row["scope"] for row in estimate["internal_month"]["scopes"]],
                         ["organization", "project", "provider"])
        self.assertNotIn("repeat", estimate)
        # A ceiling below the request blocks it and names the scope; no job or reservation is written.
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=5):
            blocked = self.post(self.owner, {"handler": "crawl_site", "input": CRAWL}).json()["estimate"]
        self.assertEqual((blocked["fits"], blocked["blocked_by"]), (False, ["internal_project"]))
        self.assertEqual((JobRun.objects.count(), UsageReservation.objects.count(), JobSchedule.objects.count()), counts)

    def test_repeat_projects_slots_and_the_first_run_out(self):
        now = timezone.now().replace(day=10, hour=12, minute=0, second=0, microsecond=0)
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=15):
            estimate = job_estimate(project=self.project, actor=self.owner, handler="crawl_site",
                                    input_snapshot=CRAWL, repeat={"interval_minutes": 1440, "occurrences": 3},
                                    now=now)
        repeat = estimate["repeat"]
        self.assertEqual((repeat["units_per_run"], repeat["total_units"], repeat["first_at"]),
                         (7, 21, (now + timedelta(days=1)).isoformat()))
        project_scope = next(row for row in estimate["internal_month"]["scopes"] if row["scope"] == "project")
        self.assertEqual((project_scope["slots_in_window"], project_scope["units_in_window"],
                          project_scope["runs_out_at"]), (3, 21, (now + timedelta(days=3)).isoformat()))
        self.assertEqual(repeat["runs_out_at"], (now + timedelta(days=3)).isoformat())
        for bad in ({"interval_minutes": 59, "occurrences": 3}, {"interval_minutes": 1440, "occurrences": 0},
                    {"interval_minutes": 1440, "occurrences": 367}, {"interval_minutes": True, "occurrences": 3}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                job_estimate(project=self.project, actor=self.owner, handler="crawl_site", input_snapshot=CRAWL,
                             repeat=bad, now=now)

    def test_estimate_is_project_scoped_role_checked_and_strict(self):
        body = {"handler": "crawl_site", "input": CRAWL}
        self.assertEqual(self.post(self.stranger, body).status_code, 404)
        other_url = f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}/usage/estimate/"
        self.assertEqual(self.post(self.owner, body, other_url).status_code, 404)
        self.assertEqual(self.post(self.viewer, body).status_code, 403)
        self.assertEqual(Client().post(self.estimate_url, data=json.dumps(body),
                                       content_type="application/json").status_code, 401)
        self.assertEqual(self.client_for(self.owner).get(self.estimate_url).status_code, 405)
        for bad in ({"handler": "no_such_handler", "input": {}}, {"handler": "crawl_site", "input": {"seeds": []}},
                    {"handler": "crawl_site", "input": {**CRAWL, "page_limit": True}},
                    {"handler": "crawl_site", "input": CRAWL, "extra": 1},
                    {"handler": "crawl_site", "input": CRAWL, "repeat": {"interval_minutes": 1440}},
                    {"handler": "crawl_site"}, {"handler": ["crawl_site"], "input": CRAWL}, []):
            self.assertEqual(self.post(self.owner, bad).status_code, 400, bad)
        self.assertEqual(self.client_for(self.owner).post(self.estimate_url, data="{", content_type="application/json")
                         .status_code, 400)

    def test_forecast_projects_recent_burn_for_managers_only(self):
        now = timezone.now().replace(day=20, hour=12, minute=0, second=0, microsecond=0)
        self.reserve(10, now.replace(day=15))
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=12):
            forecast = quota_forecast(project=self.project, actor=self.owner, now=now)
        windows = {row["scope"]: row for row in forecast["windows"]}
        self.assertEqual(list(windows), ["commercial", "internal_organization", "internal_project"])
        project_window = windows["internal_project"]
        self.assertEqual((project_window["used_units"], project_window["remaining_units"],
                          project_window["units_in_lookback"]), (10, 2, 10))
        self.assertEqual(project_window["forecast"]["runs_out_at"],
                         (now + timedelta(seconds=2 * 14 * 86400 // 10)).isoformat())
        self.assertEqual(windows["internal_organization"]["forecast"]["reason"], "lasts_through_window")
        self.assertEqual(forecast["by_provider"], [{"provider": "crawler", "units_in_lookback": 10}])

        response = self.client_for(self.owner).get(self.forecast_url)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["forecast"]["method"], "usage-forecast-v1")
        self.assertEqual(self.client_for(self.viewer).get(self.forecast_url).status_code, 403)
        self.assertEqual(self.client_for(self.stranger).get(self.forecast_url).status_code, 404)
        self.assertEqual(Client().get(self.forecast_url).status_code, 401)
        self.assertEqual(self.client_for(self.owner).get(self.forecast_url, {"x": "1"}).status_code, 400)


@override_settings(GOOGLE_OAUTH_CLIENT_ID="fixture-client", GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                   GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
                   GOOGLE_ANALYTICS_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SourceUsageEstimateTests(TestCase):
    """C22.1f: Search Console/GA4 sync estimates are built server-side exactly as the launch builds them."""

    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("source-estimate-owner@example.com", password="test-password")
        self.member = users.create_user("source-estimate-member@example.com", password="test-password")
        self.stranger = users.create_user("source-estimate-stranger@example.com", password="test-password")
        for user in (self.owner, self.member, self.stranger):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Source estimate org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.member,
                                              role=MembershipRole.MEMBER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Source estimate",
                                      canonical_origin="https://sync.example")
        ProjectOriginVerification.objects.create(
            organization=self.organization, project=self.project, origin=self.project.canonical_origin,
            challenge_digest="a" * 64, state=ProjectOriginVerification.State.VERIFIED, verified_at=timezone.now())
        self.day = (timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=5)).isoformat()

    def url(self, connection, project=None):
        project = project or self.project
        return (f"/api/organizations/{project.organization_id}/projects/{project.pk}"
                f"/usage/estimate/sources/{connection.pk}/")

    def post(self, user, connection, body, project=None):
        client = Client()
        client.force_login(user)
        return client.post(self.url(connection, project), data=json.dumps(body), content_type="application/json")

    def gsc_source(self, site_url, **connection_fields):
        property_id = normalize_external_property("google_search_console", site_url)
        grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=GSC_SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=property_id, selected_site_url=site_url,
            selected_origins=[self.project.canonical_origin] if property_id.startswith("sc-domain:") else [])
        connection = IntegrationConnection(project=self.project, provider="google_search_console",
                                           external_property_id=property_id,
                                           credential_reference=grant.credential_reference,
                                           timezone="America/Los_Angeles", **connection_fields)
        connection.save()
        return connection, grant

    def queued_units(self, connection, grant, dimensions, key):
        with patch("jobs.services.dispatch_pending"):
            job = queue_search_console_sync(project=self.project, actor=self.owner, connection=connection,
                                            grant=grant, day=self.day, dimensions=dimensions, idempotency_key=key)
        return job.usage.reserved_units

    def counts(self):
        return JobRun.objects.count(), UsageReservation.objects.count()

    def test_search_console_estimate_matches_the_launch_reservation(self):
        prefix, prefix_grant = self.gsc_source(
            "https://sync.example/", capabilities=["api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1")
        domain, domain_grant = self.gsc_source(
            "sc-domain:sync.example", capabilities=["api_sync", "page_metrics"], available_dimensions=["page"],
            source_semantics="search_console_domain_pages", source_semantics_version="gsc-domain-page-v1")
        before = self.counts()
        response = self.post(self.owner, prefix, {"day": self.day, "dimensions": ["query"]})
        self.assertEqual(response.status_code, 200, response.content)
        estimate = response.json()["estimate"]
        self.assertEqual((response.json()["connection_id"], estimate["handler"], estimate["provider"],
                          estimate["units"], estimate["fits"]),
                         (prefix.pk, "sync_search_console", "search_console_api", 3, True))
        self.assertNotIn("grant", response.content.decode())
        domain_estimate = self.post(self.owner, domain, {"day": self.day, "dimensions": ["page"]})
        self.assertEqual(domain_estimate.status_code, 200, domain_estimate.content)
        self.assertEqual(domain_estimate.json()["estimate"]["units"], 2)
        # A domain source refuses query rows at launch, so the estimate refuses too instead of quoting 2 units.
        self.assertEqual(self.post(self.owner, domain, {"day": self.day, "dimensions": ["query"]}).status_code, 400)
        too_recent = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date().isoformat()
        self.assertEqual(self.post(self.owner, prefix, {"day": too_recent, "dimensions": ["query"]}).status_code, 400)
        self.assertEqual(self.counts(), before)
        # Parity: the real launch from the same source reserves exactly the estimated units.
        self.assertEqual(self.queued_units(prefix, prefix_grant, ["query"], "prefix"), 3)
        self.assertEqual(self.queued_units(domain, domain_grant, ["page"], "domain"), 2)

    def test_ga4_estimate_matches_the_launch_reservation(self):
        grant = GA4OAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner,
            encrypted_refresh_token=encrypt_ga4_refresh_token("REFRESH_SECRET"), scope=GA4_SCOPE,
            property_id="12345", selected_origins=[self.project.canonical_origin],
            state=GA4OAuthGrant.State.ACTIVE, verified_at=timezone.now())
        connection = IntegrationConnection.objects.create(
            project=self.project, provider="google_analytics_4", external_property_id="12345",
            credential_reference=grant.credential_reference, capabilities=["api_sync", "landing_metrics"],
            available_dimensions=["hostname", "landing_page"], source_semantics="ga4_landing_pages",
            source_semantics_version="ga4-data-v1", timezone="Europe/Istanbul", currency="USD")
        day = timezone.now().astimezone(ZoneInfo("Europe/Istanbul")).date() - timedelta(days=5)
        body = {"day": day.isoformat(), "report_kind": "all_channels"}
        # Without an owner-confirmed stream mapping the launch refuses, and so does the estimate.
        self.assertEqual(self.post(self.owner, connection, body).status_code, 400)
        GA4StreamOriginMapping.objects.create(
            organization=self.organization, project=self.project, connection=connection, property_id="12345",
            stream_id="10", origin=self.project.canonical_origin, attestation=ATTESTATION,
            confirmed_by=self.owner, confirmed_at=timezone.now())
        before = self.counts()
        response = self.post(self.owner, connection, body)
        self.assertEqual(response.status_code, 200, response.content)
        estimate = response.json()["estimate"]
        self.assertEqual((estimate["handler"], estimate["provider"], estimate["units"]),
                         ("sync_ga4_landing", "google_analytics_4", 5))
        for bad in ({**body, "report_kind": "no_such_report"}, {**body, "day": f"{day.isoformat()}T00:00"},
                    {"day": body["day"], "dimensions": ["page"]}):
            self.assertEqual(self.post(self.owner, connection, bad).status_code, 400, bad)
        self.assertEqual(self.counts(), before)
        with patch("integrations.ga4_sync.google_analytics_oauth_client",
                   return_value=GoogleOAuthClient("fixture-id", "fixture-secret", "")), \
                patch("jobs.services.dispatch_pending"):
            job = queue_ga4_landing_sync(project=self.project, actor=self.owner, connection=connection,
                                         grant=grant, day=day, idempotency_key="ga4-parity")
        self.assertEqual(job.usage.reserved_units, estimate["units"])

    def test_source_estimate_is_project_scoped_and_manager_only(self):
        prefix, _grant = self.gsc_source(
            "https://sync.example/", capabilities=["api_sync", "query_metrics"], available_dimensions=["query"],
            source_semantics="search_console_performance", source_semantics_version="gsc-performance-v1")
        body = {"day": self.day, "dimensions": ["query"]}
        other = create_project(organization=create_organization(user=self.stranger, name="Other source org"),
                               user=self.stranger, name="Other", canonical_origin="https://other.example")
        foreign = IntegrationConnection.objects.create(
            project=other, provider="google_search_console", external_property_id="https://other.example/",
            capabilities=["api_sync", "query_metrics"], available_dimensions=["query"],
            source_semantics="search_console_performance", source_semantics_version="gsc-performance-v1",
            timezone="America/Los_Angeles")
        self.assertEqual(self.post(self.stranger, prefix, body).status_code, 404)
        # Another project's source id under this project, and this source under the stranger's project, are unknown.
        self.assertEqual(self.post(self.owner, foreign, body).status_code, 404)
        self.assertEqual(self.post(self.stranger, prefix, body, project=other).status_code, 404)
        # A member may launch jobs but not syncs (MANAGE_PROJECT), so the estimate is refused by role.
        self.assertEqual(self.post(self.member, prefix, body).status_code, 403)
        self.assertEqual(Client().post(self.url(prefix), data=json.dumps(body),
                                       content_type="application/json").status_code, 401)
        owner = Client()
        owner.force_login(self.owner)
        self.assertEqual(owner.get(self.url(prefix)).status_code, 405)
        for bad in ({**body, "report_kind": "all_channels"}, {"day": self.day}, [], {**body, "dimensions": "query"}):
            self.assertEqual(self.post(self.owner, prefix, bad).status_code, 400, bad)
        self.assertEqual(self.post(self.owner, prefix, body).status_code, 200)
