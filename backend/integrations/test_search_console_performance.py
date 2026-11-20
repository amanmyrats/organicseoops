from datetime import timedelta
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import TransactionTestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs.services import execute_job
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project

from .google_tokens import GoogleTokens, SCOPE
from .models import GoogleOAuthGrant, IntegrationConnection
from .search_console import queue_search_console_csv_import
from .search_console_sync import execute_search_console_sync, queue_search_console_sync
from .services import create_connection


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/csv"}),
                   GOOGLE_OAUTH_CLIENT_ID="fixture-client", GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                   GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SearchConsolePerformanceTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        users = get_user_model().objects
        self.owner = users.create_user("perf-owner@example.com", password="test-password")
        self.viewer = users.create_user("perf-viewer@example.com", password="test-password")
        self.outsider = users.create_user("perf-outsider@example.com", password="test-password")
        for user in (self.owner, self.viewer, self.outsider):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Performance org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Performance site",
                                      canonical_origin="https://perf.example")
        self.connection = create_connection(
            project=self.project, user=self.owner, provider="google_search_console",
            external_property_id="https://perf.example/", capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles",
        )
        self.end = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=4)

    def url(self, connection=None, project=None, **query):
        path = reverse("google-search-performance", args=[self.organization.pk, (project or self.project).pk,
                                                          (connection or self.connection).pk])
        return path + ("?" + "&".join(f"{key}={value}" for key, value in query.items()) if query else "")

    def import_csv(self, content, *, start, end, granularity=None):
        job = queue_search_console_csv_import(connection=self.connection, user=self.owner, content=content,
                                              date_start=start, date_end=end, date_granularity=granularity)
        self.assertTrue(execute_job(job.pk))

    def test_daily_series_keeps_missing_days_unknown_and_compares_only_complete_windows(self):
        start = self.end - timedelta(days=6)
        rows = "".join(f"{(start + timedelta(days=offset)).isoformat()},{offset + 1},{(offset + 1) * 10},10%,{offset + 2}\n"
                       for offset in range(7) if offset != 3)
        self.import_csv(("Date,Clicks,Impressions,CTR,Position\n" + rows).encode(), start=start, end=self.end, granularity="day")
        self.import_csv(b"Top queries,Clicks,Impressions,CTR,Position\nlow,1,10,10%,5\nhigh,9,40,22.5%,2\n",
                        start=start, end=self.end)
        self.client.force_login(self.viewer)
        response = self.client.get(self.url(days=7))
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["window_days"], body["end"], body["missing_days"]), (7, self.end.isoformat(), "unknown"))
        self.assertEqual(len(body["series"]), 7)
        self.assertEqual([point["clicks"] for point in body["series"]], [1, 2, 3, None, 5, 6, 7])
        self.assertEqual(body["series"][0]["source"], "csv_import")
        self.assertEqual(body["current"]["observed_days"], 6)
        self.assertEqual((body["current"]["clicks"], body["current"]["impressions"], body["current"]["ctr"]), (24, 240, "0.100000"))
        self.assertIsNone(body["previous"])  # The prior window has no coverage, so change is unknown.
        self.assertEqual(body["top_queries"]["source"], "csv_import")
        self.assertEqual([row["key"] for row in body["top_queries"]["rows"]], ["high", "low"])
        self.assertIsNone(body["top_pages"])
        self.client.force_login(self.outsider)
        self.assertEqual(self.client.get(self.url()).status_code, 404)
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get(self.url(days=30)).status_code, 400)
        self.assertEqual(self.client.get(self.url(days=7, extra=1)).status_code, 400)
        self.assertEqual(self.client.post(self.url()).status_code, 405)

    def test_api_daily_snapshot_wins_over_csv_and_empty_answers_stay_unknown(self):
        day = self.end - timedelta(days=1)
        self.import_csv(f"Date,Clicks,Impressions,CTR,Position\n{day.isoformat()},1,10,10%,4\n".encode(),
                        start=day, end=day, granularity="day")
        grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=self.connection.external_property_id,
            selected_site_url="https://perf.example/",
        )
        self.connection.credential_reference = grant.credential_reference
        self.connection.save()
        refresh = lambda **kwargs: GoogleTokens("fixture-access", None, timezone.now() + timedelta(minutes=20))
        site = lambda **kwargs: {"siteUrl": "https://perf.example/", "permissionLevel": "siteOwner"}
        answers = {day: [{"keys": [day.isoformat()], "clicks": 5, "impressions": 50, "ctr": .1, "position": 3}],
                   self.end: []}
        for index, target in enumerate((day, self.end)):
            with patch("jobs.services.dispatch_pending"):
                job = queue_search_console_sync(project=self.project, actor=self.owner, connection=self.connection,
                    grant=grant, day=target, dimensions=["date"], idempotency_key=f"perf-{index}")
            rows = answers[target]
            self.assertTrue(execute_search_console_sync(job.pk, refresh=refresh, verify_site=site,
                query=lambda rows=rows, **kwargs: {"responseAggregationType": "byProperty", "rows": rows}))
        self.client.force_login(self.owner)
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual(body["end"], day.isoformat())
        self.assertEqual(body["series"][-1], {"day": day.isoformat(), "clicks": 5, "impressions": 50, "source": "api_sync"})
        self.assertEqual((body["current"]["observed_days"], body["current"]["position"]), (1, "3.00"))

    def test_top_pages_are_filtered_to_a_path_scope_before_the_cut_and_default_scope_is_unchanged(self):
        start, csv_end = self.end - timedelta(days=13), self.end - timedelta(days=7)
        outside = [(f"https://perf.example/other-{index}", 50 + index) for index in range(10)]
        rows = [*outside, ("https://perf.example/blogger", 40), ("https://perf.example/blog/a", 3),
                ("https://perf.example/blog", 2)]
        self.import_csv(("Top pages,Clicks,Impressions,CTR,Position\n" + "".join(
            f"{url},{clicks},{clicks * 10},10%,4\n" for url, clicks in rows)).encode(), start=start, end=csv_end)
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual(len(body["top_pages"]["rows"]), 10)  # Default scope: the unchanged top-10 cut.
        self.assertEqual({key: body["scope"][key] for key in ("mode", "applied", "rows_outside_scope", "state")},
                         {"mode": "domain", "applied": False, "rows_outside_scope": 0, "state": "valid"})
        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={
            "scope_mode": "path", "scope_path": "/blog"})
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual((body["top_pages"]["source"], [row["key"] for row in body["top_pages"]["rows"]]),
                         ("csv_import", ["https://perf.example/blog/a", "https://perf.example/blog"]))
        self.assertEqual({key: body["scope"][key] for key in ("mode", "path", "applied", "rows_outside_scope")},
                         {"mode": "path", "path": "/blog", "applied": True, "rows_outside_scope": 11})
        self.assertEqual((body["scope"]["applies_to"], body["scope"]["property_wide"]),
                         (["top_pages"], ["series", "current", "previous", "top_queries"]))
        # A newer API report wins; a report whose rows are all outside the scope is empty, not absent.
        grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=self.connection.external_property_id,
            selected_site_url="https://perf.example/",
        )
        self.connection.credential_reference = grant.credential_reference
        self.connection.save()
        for index, (day, keys) in enumerate(((self.end - timedelta(days=1), ["/about", "/blog/x"]),
                                             (self.end, ["/about"]))):
            job = queue_search_console_sync(project=self.project, actor=self.owner, connection=self.connection,
                grant=grant, day=day, dimensions=["page"], idempotency_key=f"perf-page-{index}")
            answer = [{"keys": [f"https://perf.example{key}"], "clicks": 9 - position, "impressions": 90,
                       "ctr": .1, "position": 2} for position, key in enumerate(keys)]
            self.assertTrue(execute_search_console_sync(job.pk,
                refresh=lambda **kwargs: GoogleTokens("fixture-access", None, timezone.now() + timedelta(minutes=20)),
                verify_site=lambda **kwargs: {"siteUrl": "https://perf.example/", "permissionLevel": "siteOwner"},
                query=lambda answer=answer, **kwargs: {"responseAggregationType": "byPage", "rows": answer}))
            body = self.client.get(self.url(days=7)).json()
            self.assertEqual((body["top_pages"]["source"], body["top_pages"]["start"]), ("api_sync", day.isoformat()))
            self.assertEqual([row["key"] for row in body["top_pages"]["rows"]],
                             ["https://perf.example/blog/x"] if index == 0 else [])
            self.assertEqual(body["scope"]["rows_outside_scope"], 1)
        # An unreadable stored scope withholds page rows; it never serves them unfiltered.
        with patch("tenancy.project_scope.ProjectScope.for_project", side_effect=ValidationError("invalid")):
            body = self.client.get(self.url(days=7)).json()
        self.assertEqual((body["top_pages"]["rows"], body["scope"]["state"], body["scope"]["applied"]),
                         ([], "invalid_scope_rows_withheld", True))

    def test_other_project_and_non_google_sources_are_not_found(self):
        other_org = create_organization(user=self.outsider, name="Other org")
        other = create_project(organization=other_org, user=self.outsider, name="Other",
                               canonical_origin="https://other.example")
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get(self.url(project=other)).status_code, 404)
        bing = IntegrationConnection.objects.create(
            project=self.project, provider="bing_webmaster", external_property_id="https://perf.example",
            capabilities=["api_sync", "indexing_status", "query_metrics", "sitemaps"], available_dimensions=["date", "query"],
            source_semantics="bing_webmaster_stats", source_semantics_version="bing-webmaster-stats-v1",
            timezone="source_timestamp_offset", state=IntegrationConnection.State.DISCONNECTED,
        )
        self.assertEqual(self.client.get(self.url(connection=bing)).status_code, 404)
        empty = self.client.get(self.url()).json()
        self.assertEqual((empty["end"], empty["series"], empty["current"], empty["top_queries"]), (None, [], None, None))
