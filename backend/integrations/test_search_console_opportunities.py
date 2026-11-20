from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .google_tokens import GoogleTokens, SCOPE
from .models import GoogleOAuthGrant
from .search_console_opportunities import _bucket, content_decay, ctr_outliers, low_hanging_fruit, position_buckets
from .search_console_sync import execute_search_console_sync, queue_search_console_sync
from .services import create_connection


def _row(clicks, impressions, position, days=7):
    return {"clicks": clicks, "impressions": impressions, "position": position, "days_in_top_rows": days}


class OpportunityFunctionTests(SimpleTestCase):
    def test_bucket_edges_use_the_next_buckets_first_position_and_unknown_is_never_zero(self):
        cases = {"1.00": "1-3", "3.99": "1-3", "4.00": "4-10", "10.50": "4-10", "11.00": "11-20",
                 "20.99": "11-20", "21.00": "21-50", "50.90": "21-50", "51.00": "51-100", "100.50": "51-100",
                 "101.00": "101+", "250.00": "101+", "0.50": "unknown", None: "unknown"}
        self.assertEqual({position: _bucket(position) for position in cases}, cases)

    def test_buckets_are_zero_filled_in_label_order_and_sum_clicks_and_impressions(self):
        buckets = position_buckets({"a": _row(5, 50, "2.00"), "b": _row(1, 10, "3.50"), "c": _row(0, 7, None),
                                    "d": _row(2, 20, "150.00")})
        self.assertEqual([entry["bucket"] for entry in buckets],
                         ["1-3", "4-10", "11-20", "21-50", "51-100", "101+", "unknown"])
        by_label = {entry["bucket"]: entry for entry in buckets}
        self.assertEqual(by_label["1-3"], {"bucket": "1-3", "keys": 2, "clicks": 6, "impressions": 60})
        self.assertEqual(by_label["4-10"]["keys"], 0)
        self.assertEqual((by_label["unknown"]["keys"], by_label["unknown"]["impressions"]), (1, 7))
        self.assertEqual((by_label["101+"]["keys"], by_label["101+"]["clicks"]), (1, 2))

    def test_low_hanging_fruit_needs_position_4_to_20_and_100_impressions_most_impressions_first(self):
        keys = {"edge-low": _row(1, 100, "4.00"), "edge-high": _row(3, 150, "20.00"), "too-high": _row(9, 500, "3.99"),
                "too-low": _row(1, 500, "20.01"), "thin": _row(0, 99, "8.00"), "unknown": _row(0, 900, None),
                "big": _row(20, 400, "12.00"), "partial": _row(1, 150, "9.00", days=2)}
        rows, total = low_hanging_fruit(keys, 7)
        self.assertEqual([row["key"] for row in rows], ["big", "edge-high", "partial", "edge-low"])
        self.assertEqual(total, 4)
        self.assertEqual({row["key"]: row["exact"] for row in rows},
                         {"big": True, "edge-high": True, "partial": False, "edge-low": True})
        self.assertEqual(rows[0]["ctr"], "0.050000")
        self.assertEqual(Decimal(rows[3]["ctr"]), Decimal("0.01"))

    def test_fruit_rows_are_capped_and_the_total_is_kept(self):
        keys = {f"key-{index:03d}": _row(0, 100 + index, "8.00") for index in range(60)}
        rows, total = low_hanging_fruit(keys, 7)
        self.assertEqual((len(rows), total), (50, 60))
        self.assertEqual(rows[0]["key"], "key-059")


class CtrOutlierFunctionTests(SimpleTestCase):
    def test_baseline_is_the_median_of_the_projects_own_bucket_and_needs_five_eligible_keys(self):
        keys = {f"ok-{index}": _row(10, 100, "6.00") for index in range(4)}
        keys["weak"] = _row(2, 200, "7.00")
        keys.update({f"few-{index}": _row(0, 500, "15.00") for index in range(4)})
        keys.update({f"zero-{index}": _row(0, 100, "2.00") for index in range(5)})
        keys.update({"thin": _row(0, 99, "6.00"), "unknown": _row(0, 900, None), "deep": _row(0, 900, "150.00")})
        rows, total, baselines = ctr_outliers(keys, 7)
        by_bucket = {entry["bucket"]: entry for entry in baselines}
        self.assertEqual([entry["bucket"] for entry in baselines], ["1-3", "4-10", "11-20", "21-50", "51-100"])
        self.assertEqual((by_bucket["4-10"]["eligible_keys"], by_bucket["4-10"]["median_ctr"], by_bucket["4-10"]["reason"]),
                         (5, "0.100000", None))
        self.assertEqual((by_bucket["11-20"]["eligible_keys"], by_bucket["11-20"]["median_ctr"],
                          by_bucket["11-20"]["reason"]), (4, None, "too_few_peers"))
        self.assertEqual((by_bucket["1-3"]["median_ctr"], by_bucket["1-3"]["reason"]), ("0.000000", "baseline_zero"))
        self.assertEqual((by_bucket["21-50"]["eligible_keys"], by_bucket["21-50"]["reason"]), (0, "too_few_peers"))
        self.assertEqual(total, 1)
        self.assertEqual((rows[0]["key"], rows[0]["bucket"], rows[0]["ctr"], rows[0]["baseline_ctr"],
                          rows[0]["ctr_vs_baseline"], rows[0]["clicks_below_baseline"], rows[0]["exact"]),
                         ("weak", "4-10", "0.010000", "0.100000", "0.1000", "18.0", True))

    def test_even_counts_use_the_mean_of_the_middle_values_and_the_half_ratio_edge_is_not_an_outlier(self):
        keys = {f"key-{index}": _row(index, 100, "30.00") for index in range(1, 7)}
        rows, total, baselines = ctr_outliers(keys, 7)
        self.assertEqual({entry["bucket"]: entry["median_ctr"] for entry in baselines}["21-50"], "0.035000")
        self.assertEqual([row["key"] for row in rows], ["key-1"])
        edge = {f"edge-{number}": _row(clicks, 100, "30.00") for number, clicks in enumerate((2, 4, 4, 4, 4))}
        self.assertEqual(ctr_outliers(edge, 7)[:2], ([], 0))

    def test_outlier_rows_are_capped_and_ordered_by_clicks_below_baseline(self):
        keys = {f"low-{index:03d}": _row(0, 100 + index, "8.00") for index in range(60)}
        keys.update({f"high-{index}": _row(50, 100, "8.00") for index in range(70)})
        rows, total, _baselines = ctr_outliers(keys, 7)
        self.assertEqual((len(rows), total), (50, 60))
        self.assertEqual(rows[0]["key"], "low-059")


class ContentDecayFunctionTests(SimpleTestCase):
    def test_only_keys_listed_in_both_windows_with_a_fifth_fall_and_enough_clicks_decay(self):
        previous = {"edge": _row(100, 1000, "5.00"), "just-short": _row(100, 1000, "5.00"),
                    "small": _row(19, 300, "5.00"), "grew": _row(50, 500, "5.00"), "same": _row(50, 500, "5.00"),
                    "left-big": _row(60, 600, "5.00"), "left-small": _row(5, 50, "5.00"),
                    "big-drop": _row(200, 2000, "3.00"), "null-pos": _row(40, 400, None)}
        current = {"edge": _row(80, 900, "6.00"), "just-short": _row(81, 900, "6.00"), "small": _row(0, 100, "9.00"),
                   "grew": _row(70, 500, "4.00"), "same": _row(50, 500, "5.00"), "entered": _row(300, 3000, "2.00"),
                   "big-drop": _row(50, 1800, "4.00", 3), "null-pos": _row(10, 400, None)}
        rows, total, left = content_decay(previous, current, 7)
        self.assertEqual([row["key"] for row in rows], ["big-drop", "null-pos", "edge"])
        self.assertEqual((total, left), (3, 1))
        big = rows[0]
        self.assertEqual((big["clicks_lost"], big["clicks_change_pct"], big["exact"], big["change"]["position"]),
                         (150, "-75.0", False, "1.00"))
        self.assertEqual((rows[1]["change"]["position"], rows[2]["clicks_change_pct"]), (None, "-20.0"))
        self.assertTrue(all(row["evidence"] == "search_console_api_top_rows_candidate_not_proven_business_value"
                            for row in rows))

    def test_rows_are_capped_and_the_total_is_kept(self):
        previous = {f"page-{index:03d}": _row(100, 1000, "5.00") for index in range(60)}
        current = {key: _row(10, 1000, "5.00") for key in previous}
        rows, total, left = content_decay(previous, current, 7)
        self.assertEqual((len(rows), total, left), (50, 60, 0))
        self.assertEqual(rows[0]["key"], "page-000")


@override_settings(STORAGES=TEST_STORAGES, GOOGLE_OAUTH_CLIENT_ID="fixture-client",
                   GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                   GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SearchConsoleOpportunityApiTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        users = get_user_model().objects
        self.owner = users.create_user("opp-owner@example.com", password="test-password")
        self.viewer = users.create_user("opp-viewer@example.com", password="test-password")
        self.outsider = users.create_user("opp-outsider@example.com", password="test-password")
        for user in (self.owner, self.viewer, self.outsider):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Opportunity org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Opportunity site",
                                      canonical_origin="https://opportunity.example")
        self.connection = self.connect(self.project, self.owner, "https://opportunity.example/")
        self.grant = self.grant_for(self.project, self.owner, self.connection, "https://opportunity.example/")
        self.end = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=4)
        self.synced = 0

    @staticmethod
    def connect(project, user, property_id):
        return create_connection(
            project=project, user=user, provider="google_search_console", external_property_id=property_id,
            capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles")

    def grant_for(self, project, user, connection, site):
        grant = GoogleOAuthGrant.objects.create(
            organization=project.organization, project=project, actor=user, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=connection.external_property_id,
            selected_site_url=site)
        connection.credential_reference = grant.credential_reference
        connection.save()
        return grant

    def url(self, project=None, connection=None, **query):
        path = reverse("google-search-performance-opportunities",
                       args=[self.organization.pk, (project or self.project).pk, (connection or self.connection).pk])
        return path + ("?" + "&".join(f"{key}={value}" for key, value in query.items()) if query else "")

    def sync(self, day, rows):
        self.synced += 1
        job = queue_search_console_sync(project=self.project, actor=self.owner, connection=self.connection,
                                        grant=self.grant, day=day, dimensions=["query"],
                                        idempotency_key=f"opportunity-{self.synced}")
        refresh = lambda **kwargs: GoogleTokens("fixture-access", None, timezone.now() + timedelta(minutes=20))
        site = lambda **kwargs: {"siteUrl": "https://opportunity.example/", "permissionLevel": "siteOwner"}
        answer = [{"keys": [key], "clicks": clicks, "impressions": impressions, "ctr": clicks / impressions,
                   "position": position} for key, clicks, impressions, position in rows]
        self.assertTrue(execute_search_console_sync(job.pk, refresh=refresh, verify_site=site,
            query=lambda **kwargs: {"responseAggregationType": "byProperty", "rows": answer}))

    @staticmethod
    def day_rows(offset):
        rows = [("top", 10, 100, 2), ("fruit", 1, 20, 6), ("thin", 1, 10, 8), ("deep", 0, 30, 120),
                ("edge", 0, 20, 20)]
        if offset == 0:
            rows.append(("partial", 2, 200, 10))
        return rows

    def test_viewer_reads_buckets_and_fruit_after_a_complete_window_and_outsiders_get_nothing(self):
        days = [self.end - timedelta(days=offset) for offset in range(7)]
        for offset, day in enumerate(days[:6]):
            self.sync(day, self.day_rows(offset))
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual((body["available"], body["reason"], body["days_with_report"]),
                         (False, "incomplete_window_coverage", 6))
        self.assertEqual((body["position_buckets"], body["low_hanging_fruit"], body["keys_in_top_rows"]), ([], [], None))
        self.sync(days[6], self.day_rows(6))
        response = self.client.get(self.url(days=7))
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["available"], body["reason"], body["method"], body["coverage"]),
                         (True, None, "gsc-opportunities-v1", "top_rows_only"))
        self.assertEqual((body["first_day"], body["last_day"], body["days_with_report"], body["keys_in_top_rows"]),
                         (days[6].isoformat(), days[0].isoformat(), 7, 6))
        buckets = {entry["bucket"]: entry for entry in body["position_buckets"]}
        self.assertEqual({label: entry["keys"] for label, entry in buckets.items() if entry["keys"]},
                         {"1-3": 1, "4-10": 3, "11-20": 1, "101+": 1})
        self.assertEqual((buckets["1-3"]["clicks"], buckets["1-3"]["impressions"]), (70, 700))
        fruit = {row["key"]: row for row in body["low_hanging_fruit"]}
        self.assertEqual(sorted(fruit), ["edge", "fruit", "partial"])
        self.assertEqual([row["key"] for row in body["low_hanging_fruit"]], ["partial", "fruit", "edge"])
        self.assertEqual((fruit["fruit"]["clicks"], fruit["fruit"]["impressions"], fruit["fruit"]["ctr"],
                          fruit["fruit"]["position"], fruit["fruit"]["exact"]), (7, 140, "0.050000", "6.00", True))
        self.assertEqual((fruit["partial"]["days_in_top_rows"], fruit["partial"]["exact"]), (1, False))
        self.assertEqual((body["low_hanging_fruit_total"], body["truncated"]), (3, False))
        self.client.force_login(self.outsider)
        self.assertEqual(self.client.get(self.url(days=7)).status_code, 404)

    def test_viewer_reads_ctr_outliers_against_the_projects_own_median_and_outsiders_get_nothing(self):
        days = [self.end - timedelta(days=offset) for offset in range(7)]
        rows = [(f"fine-{index}", 10, 100, 6) for index in range(4)] + [("weak", 1, 100, 6)]
        for day in days:
            self.sync(day, rows)
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7)).json()
        self.assertEqual((body["available"], body["ctr_outliers_total"], body["ctr_outliers_truncated"]), (True, 1, False))
        self.assertEqual({entry["bucket"]: entry["median_ctr"] for entry in body["ctr_baselines"]}["4-10"], "0.100000")
        row = body["ctr_outliers"][0]
        self.assertEqual((row["key"], row["ctr"], row["clicks_below_baseline"], row["exact"], row["evidence"]),
                         ("weak", "0.010000", "63.0", True,
                          "search_console_api_top_rows_candidate_not_proven_business_value"))
        self.assertEqual((body["thresholds"]["outlier_min_peers"], body["thresholds"]["outlier_ctr_below_baseline_ratio"]),
                         (5, "0.5"))
        self.assertIn("ctr_outliers", body["formula"])
        self.client.force_login(self.outsider)
        self.assertEqual(self.client.get(self.url(days=7)).status_code, 404)

    def test_viewer_reads_content_decay_only_when_both_windows_are_complete_and_outsiders_get_nothing(self):
        days = [self.end - timedelta(days=offset) for offset in range(14)]
        # Earlier window (days 7-13): drop 10/day, steady 10/day, light 10/day, thin 1/day, gone 10/day.
        # Current window (days 0-6): drop 3/day (-70%), steady 10, light 9 (-10%), thin 0 (under 20 earlier), gone absent.
        previous_rows = [("drop", 10, 100, 4), ("steady", 10, 100, 4), ("light", 10, 100, 4), ("thin", 1, 100, 4),
                         ("gone", 10, 100, 4)]
        current_rows = [("drop", 3, 100, 6), ("steady", 10, 100, 4), ("light", 9, 100, 4), ("thin", 0, 100, 4),
                        ("fresh", 10, 100, 4)]
        for day in days[:7]:
            self.sync(day, current_rows)
        self.client.force_login(self.viewer)
        body = self.client.get(self.url(days=7)).json()
        self.assertTrue(body["available"])
        self.assertEqual((body["content_decay"]["available"], body["content_decay"]["reason"], body["content_decay"]["rows"]),
                         (False, "incomplete_previous_window_coverage", []))
        self.assertEqual(body["content_decay"]["previous"]["days_with_report"], 0)
        for day in days[7:]:
            self.sync(day, previous_rows)
        response = self.client.get(self.url(days=7))
        self.assertEqual(response.status_code, 200)
        decay = response.json()["content_decay"]
        self.assertEqual((decay["available"], decay["reason"], decay["total"], decay["truncated"], decay["left_total"]),
                         (True, None, 1, False, 1))
        self.assertEqual((decay["previous"]["start"], decay["previous"]["end"], decay["previous"]["days_with_report"]),
                         (days[13].isoformat(), days[7].isoformat(), 7))
        row = decay["rows"][0]
        self.assertEqual((row["key"], row["previous"]["clicks"], row["current"]["clicks"], row["clicks_lost"],
                          row["clicks_change_pct"], row["exact"]), ("drop", 70, 21, 49, "-70.0", True))
        self.assertEqual(row["change"]["position"], "2.00")
        thresholds = response.json()["thresholds"]
        self.assertEqual((thresholds["decay_min_previous_clicks"], thresholds["decay_clicks_fall_ratio"]), (20, "0.2"))
        self.assertIn("content_decay", response.json()["formula"])
        self.client.force_login(self.outsider)
        self.assertEqual(self.client.get(self.url(days=7)).status_code, 404)

    def test_foreign_project_and_connection_are_404_bad_parameters_400_and_no_reports_is_a_reason(self):
        other_org = create_organization(user=self.outsider, name="Other opportunity org")
        other_project = create_project(organization=other_org, user=self.outsider, name="Other site",
                                       canonical_origin="https://other-opportunity.example")
        other_connection = self.connect(other_project, self.outsider, "https://other-opportunity.example/")
        self.client.force_login(self.viewer)
        self.assertEqual(self.client.get(self.url(project=other_project)).status_code, 404)
        self.assertEqual(self.client.get(self.url(connection=other_connection)).status_code, 404)
        for query in ({"days": 14}, {"dimension": "country"}, {"unknown": "1"}):
            self.assertEqual(self.client.get(self.url(**query)).status_code, 400)
        self.assertEqual(self.client.get(self.url()).json()["reason"], "no_api_reports")
        self.assertEqual(self.client.get(self.url(dimension="page", days=7)).json()["reason"], "no_api_reports")
        self.client.logout()
        self.assertEqual(self.client.get(self.url()).status_code, 401)
