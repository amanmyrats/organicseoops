from datetime import timedelta
from types import SimpleNamespace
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
from jobs.summary_delivery import _message
from jobs.summary_gsc_digest import gsc_change_digest
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project

from .google_tokens import GoogleTokens, SCOPE
from .models import GoogleOAuthGrant
from .search_console_sync import execute_search_console_sync, queue_search_console_sync
from .services import create_connection


@override_settings(STORAGES=TEST_STORAGES, GOOGLE_OAUTH_CLIENT_ID="fixture-client",
                   GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                   GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SearchConsoleCompareTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        users = get_user_model().objects
        self.owner = users.create_user("compare-owner@example.com", password="test-password")
        self.viewer = users.create_user("compare-viewer@example.com", password="test-password")
        self.outsider = users.create_user("compare-outsider@example.com", password="test-password")
        for user in (self.owner, self.viewer, self.outsider):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Compare org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Compare site",
                                      canonical_origin="https://compare.example")
        self.connection = create_connection(
            project=self.project, user=self.owner, provider="google_search_console",
            external_property_id="https://compare.example/",
            capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles",
        )
        self.grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=self.connection.external_property_id,
            selected_site_url="https://compare.example/",
        )
        self.connection.credential_reference = self.grant.credential_reference
        self.connection.save()
        self.end = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=4)
        self.synced = 0

    def url(self, project=None, **query):
        path = reverse("google-search-performance-compare",
                       args=[self.organization.pk, (project or self.project).pk, self.connection.pk])
        return path + ("?" + "&".join(f"{key}={value}" for key, value in query.items()) if query else "")

    def sync(self, day, rows, dimension="query"):
        self.synced += 1
        job = queue_search_console_sync(project=self.project, actor=self.owner, connection=self.connection,
                                        grant=self.grant, day=day, dimensions=[dimension],
                                        idempotency_key=f"compare-{self.synced}")
        aggregation = "byPage" if dimension == "page" else "byProperty"
        refresh = lambda **kwargs: GoogleTokens("fixture-access", None, timezone.now() + timedelta(minutes=20))
        site = lambda **kwargs: {"siteUrl": "https://compare.example/", "permissionLevel": "siteOwner"}
        answer = [{"keys": [key], "clicks": clicks, "impressions": impressions, "ctr": clicks / impressions,
                   "position": position} for key, clicks, impressions, position in rows]
        self.assertTrue(execute_search_console_sync(job.pk, refresh=refresh, verify_site=site,
            query=lambda **kwargs: {"responseAggregationType": aggregation, "rows": answer}))

    @staticmethod
    def day_rows(current, offset):
        rows = [("steady", 1 if current else 2, 20, 4 if current else 3), ("growing", 3 if current else 1, 10, 2)]
        rows.append(("fresh", 5, 50, 6) if current else ("gone", 4, 40, 8))
        if not current or offset == 0:
            rows.append(("partial", 7 if current else 1, 30, 5))
        return rows

    def test_viewer_reads_entered_left_improved_declined_over_two_complete_windows_of_this_project_only(self):
        days = [self.end - timedelta(days=offset) for offset in range(14)]
        self.sync(days[0], [("steady", 100, 200, 1)])  # Superseded by a later sync of the same day.
        for offset, day in enumerate(days):
            # Day 9 first stores an empty answer: unknown, so it does not cover the day.
            self.sync(day, [] if offset == 9 else self.day_rows(offset < 7, offset))
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual((body["comparable"], body["reason"]), (False, "incomplete_window_coverage"))
        self.assertEqual((body["current"]["days_with_report"], body["previous"]["days_with_report"]), (7, 6))
        self.assertEqual((body["rows"], body["counts"]), ([], None))
        self.sync(days[9], self.day_rows(False, 9))
        response = self.client.get(self.url(days=7, dimension="query"))
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["comparable"], body["reason"], body["method"], body["diff_method"], body["coverage"]),
                         (True, None, "gsc-compare-v1", "snapshot-diff-v1", "top_rows_only"))
        self.assertEqual((body["current"]["start"], body["current"]["end"], body["previous"]["start"]),
                         (days[6].isoformat(), days[0].isoformat(), days[13].isoformat()))
        rows = {row["key"]: row for row in body["rows"]}
        self.assertEqual({key: row["state"] for key, row in rows.items()},
                         {"steady": "declined", "growing": "improved", "fresh": "entered", "gone": "left",
                          "partial": "unchanged"})
        self.assertEqual({key: value for key, value in body["counts"].items() if value},
                         {"entered": 1, "left": 1, "improved": 1, "declined": 1, "unchanged": 1})
        self.assertEqual(rows["steady"]["previous"],
                         {"clicks": 14, "impressions": 140, "position": "3.00", "days_in_top_rows": 7})
        self.assertEqual(rows["steady"]["current"]["clicks"], 7)  # The superseded sync of that day is not read.
        self.assertEqual(rows["steady"]["change"], {"clicks": -7, "impressions": 0, "position": "1.00"})
        self.assertTrue(rows["steady"]["exact"])
        self.assertEqual((rows["partial"]["current"]["days_in_top_rows"], rows["partial"]["exact"]), (1, False))
        self.assertEqual((rows["fresh"]["previous"], rows["fresh"]["change"]["clicks"], rows["fresh"]["exact"]),
                         (None, None, False))
        self.assertEqual([row["key"] for row in body["rows"]], ["fresh", "gone", "growing", "steady", "partial"])
        self.assertEqual((body["rows_total"], body["truncated"]), (5, False))
        page = self.client.get(self.url(dimension="page")).json()
        self.assertEqual((page["comparable"], page["reason"]), (False, "no_api_reports"))
        # Tenant isolation and bad parameters.
        other_org = create_organization(user=self.outsider, name="Other org")
        other = create_project(organization=other_org, user=self.outsider, name="Other",
                               canonical_origin="https://other.example")
        self.client.force_login(self.outsider)
        self.assertEqual(self.client.get(self.url(days=7)).status_code, 404)
        self.assertEqual(self.client.get(self.url(project=other, days=7)).status_code, 404)
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get(self.url(project=other)).status_code, 404)
        for query in ({"days": 90}, {"dimension": "date"}, {"days": 7, "extra": 1}):
            self.assertEqual(self.client.get(self.url(**query)).status_code, 400)
        self.assertEqual(self.client.get(self.url() + "?days=7&days=28").status_code, 400)
        self.assertEqual(self.client.post(self.url()).status_code, 405)
        self.client.logout()
        self.assertEqual(self.client.get(self.url()).status_code, 401)

    def test_page_rows_are_filtered_to_a_path_scope_while_coverage_stays_the_stored_reports(self):
        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={
            "scope_mode": "path", "scope_path": "/blog"})
        days = [self.end - timedelta(days=offset) for offset in range(14)]
        page = lambda path: f"https://compare.example{path}"
        for offset, day in enumerate(days):
            current = offset < 7
            rows = [(page("/about"), 9, 90, 1)]
            if offset != 10:  # That stored day holds out-of-scope rows only: still a covered day.
                rows.append((page("/blog/a"), 3 if current else 1, 30, 2))
            if current:
                rows.append((page("/blog/new"), 2, 20, 3))
            if offset == 0:
                rows.append((page("/blogger"), 5, 50, 4))
            self.sync(day, rows, dimension="page")
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7, dimension="page")).json()
        self.assertEqual((body["comparable"], body["reason"], body["current"]["days_with_report"],
                          body["previous"]["days_with_report"]), (True, None, 7, 7))
        rows = {row["key"]: row for row in body["rows"]}
        self.assertEqual({key: row["state"] for key, row in rows.items()},
                         {page("/blog/a"): "improved", page("/blog/new"): "entered"})
        self.assertEqual((rows[page("/blog/a")]["previous"]["days_in_top_rows"], rows[page("/blog/a")]["exact"]),
                         (6, False))
        self.assertEqual({key: value for key, value in body["counts"].items() if value}, {"improved": 1, "entered": 1})
        self.assertEqual((body["rows_total"], body["truncated"]), (2, False))
        self.assertEqual({key: body["scope"][key] for key in ("mode", "path", "applied", "rows_outside_scope",
                                                               "applies_to", "property_wide")},
                         {"mode": "path", "path": "/blog", "applied": True, "rows_outside_scope": 15,
                          "applies_to": ["rows"], "property_wide": []})
        # Query rows have no page, so a page scope never filters them and says so.
        query = self.client.get(self.url(days=7, dimension="query")).json()
        self.assertEqual((query["scope"]["applied"], query["scope"]["property_wide"], query["reason"]),
                         (False, ["rows"], "no_api_reports"))
        ProjectConfiguration.objects.filter(project=self.project).update(scope_mode="domain", scope_path="")
        body = self.client.get(self.url(days=7, dimension="page")).json()  # Default scope: nothing filtered.
        self.assertEqual((body["rows_total"], body["scope"]["applied"], body["scope"]["rows_outside_scope"]), (4, False, 0))

    def test_weekly_digest_counts_one_property_of_this_project_in_english_and_turkish_without_query_text(self):
        days = [self.end - timedelta(days=offset) for offset in range(14)]
        for offset, day in enumerate(days[:7]):
            self.sync(day, self.day_rows(True, offset))
        digest = lambda **changes: gsc_change_digest(**{"project": self.project, "recipient": self.viewer,
                                                         "week_start": self.end, **changes})
        self.assertIsNone(digest())  # The previous week is not stored: not comparable, never "no changes".
        for offset, day in enumerate(days[7:], start=7):
            self.sync(day, self.day_rows(False, offset))
        result = digest()
        self.assertEqual((result["method"], result["window_days"], result["other_properties"]),
                         ("weekly-gsc-digest-v1", 7, 0))
        self.assertEqual(result["counts"], {"improved": 1, "declined": 1, "entered": 1, "left": 1, "unchanged": 1})
        self.assertEqual((result["current"]["start"], result["current"]["end"], result["previous"]["start"]),
                         (days[6].isoformat(), days[0].isoformat(), days[13].isoformat()))
        self.assertIsNone(digest(week_start=self.end + timedelta(days=1)))  # A stalled sync never repeats old changes.
        self.assertIsNone(digest(recipient=self.outsider))
        other_org = create_organization(user=self.outsider, name="Other digest org")
        other = create_project(organization=other_org, user=self.outsider, name="Other site",
                               canonical_origin="https://other-compare.example")
        self.assertIsNone(digest(project=other, recipient=self.outsider))  # Never another project's stored reports.
        with patch("jobs.summary_gsc_digest.search_console_compare", side_effect=ValidationError("broken")):
            self.assertIsNone(digest())
        delivery = SimpleNamespace(week_start=self.end,
                                   source_metadata={"source_counts": {"findings": 1, "actions": 0, "outcomes": 0}})
        link = f"/app/search-console/{self.organization.pk}/{self.project.pk}"
        subject, body = _message(delivery, self.project, self.viewer)
        for text in ("Search Console query changes", f"comparing {days[6].isoformat()} to {days[0].isoformat()}",
                     "queries with more clicks 1, fewer clicks 1, unchanged clicks 1",
                     "entered the stored daily top rows 1, left them 1",
                     "not new or lost queries", "sums are lower bounds", "nothing was fetched from Google", link,
                     "No new analysis was run for this message."):
            self.assertIn(text, body)
        self.viewer.product_language = "tr"
        self.viewer.save(update_fields=["product_language"])
        with override_settings(DEBUG=True):
            subject, turkish = _message(delivery, self.project, self.viewer)
        for text in ("Search Console sorgu değişiklikleri", "1 sorguda tıklama arttı, 1 sorguda azaldı",
                     "yeni veya kaybedilmiş sorgu anlamına gelmez", "toplamlar alt sınırdır", link):
            self.assertIn(text, turkish)
        for private in ("steady", "growing", "fresh", "gone", "partial", "compare.example/"):
            self.assertNotIn(private, body + turkish)
