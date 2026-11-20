from datetime import date, datetime, timedelta, timezone as dt_timezone
from decimal import Decimal
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from integrations.google_tokens import SCOPE
from integrations.models import GoogleOAuthGrant, SearchAnalyticsPageSnapshot
from integrations.search_console import queue_search_console_csv_import
from integrations.serp_models import SerpConfiguration, parse_ctr_curve
from integrations.services import create_connection
from jobs.services import execute_job
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project

from .models import JobRun, JobStatus, RankObservation, TrackedKeyword
from .rank_history import history_points, trailing_gap
from .rank_metrics import (_ratio, api_report_rows, competitor_sites, compute, gsc_candidates, gsc_index, gsc_key,
                           gsc_unavailable,
                           newest_job_per_day, pick_gsc_connection, pick_gsc_source, site_host, volume_index)
from .rank_tracking import period_start

EARLIER, LATER = date(2026, 11, 2), date(2026, 11, 9)
# Synthetic fixture, not a published CTR curve.
SYNTHETIC_RATES = {"1": "0.5", "2": "0.4", "3": "0.3", "4": "0.2", "5": "0.1",
                   **{str(position): "0.05" for position in range(6, 11)}}
SYNTHETIC_CTR = {"version": "fixture-1", "as_of": "2026-01-15", "source": "Synthetic test fixture",
                 "rates": SYNTHETIC_RATES}


def keyword(pk, text="shoes", tags=(), device="mobile"):
    return {"id": pk, "keyword": text, "location_code": 2840, "language_code": "en", "device": device,
            "tags": list(tags)}


def observation(pk, keyword_id, period, position, own=None, target="", landing=None, hour=6):
    if own is None:
        own = [] if position is None else [f"https://rank.example.com/{keyword_id}"]
    rows = [{"rank_group": position if n == 0 else position + n, "rank_absolute": 1, "url": url}
            for n, url in enumerate(own)]
    return {"id": pk, "keyword_id": keyword_id, "period_start": period, "position": position,
            "observed_at": datetime(period.year, period.month, period.day, hour, tzinfo=dt_timezone.utc),
            "landing_url": "" if position is None else (landing or own[0]), "own_results": rows,
            "target_url": target}


class RankHistoryComputeTests(SimpleTestCase):
    def test_history_points_keep_samples_apart_from_gaps_under_the_current_schedule(self):
        """C03.6f1: one point per period (its newest sample), not-in-top-10 is a point, gaps follow the current
        cadence in both change directions, and nothing is interpolated."""
        rows = [observation(1, 7, EARLIER, 9, hour=3), observation(2, 7, EARLIER, 6, hour=6),
                observation(3, 7, LATER, None), observation(4, 7, date(2026, 11, 23), 3)]
        weekly = history_points(rows, 7)
        self.assertEqual([(p["period_start"], p["position"], p["in_top_10"], p["gap_before"], p["observation_id"])
                          for p in weekly],
                         [("2026-11-02", 6, True, False, 2), ("2026-11-09", None, False, False, 3),
                          ("2026-11-23", 3, True, True, 4)])
        self.assertEqual((weekly[1]["landing_url"], weekly[0]["observed_at"]),
                         (None, "2026-11-02T06:00:00+00:00"))
        # Weekly samples read under a daily schedule: every weekly spacing reads as a gap (documented limit).
        self.assertEqual([p["gap_before"] for p in history_points(rows, 1)], [False, True, True])
        # Daily samples after a weekly history read under a weekly schedule: no gap.
        daily = rows + [observation(5, 7, date(2026, 11, 24), 4), observation(6, 7, date(2026, 11, 25), None)]
        self.assertEqual([p["gap_before"] for p in history_points(daily, 7)], [False, False, True, False, False])
        self.assertEqual([p["gap_before"] for p in history_points(daily, 1)][3:], [False, False])
        self.assertEqual(history_points([], 7), [])
        # Trailing gap: a whole current-schedule period after the latest point without a sample.
        self.assertFalse(trailing_gap(weekly, 7, date(2026, 11, 30)))
        self.assertTrue(trailing_gap(weekly, 7, date(2026, 12, 7)))
        self.assertTrue(trailing_gap(weekly, 3, date(2026, 11, 27)))
        self.assertFalse(trailing_gap([], 7, date(2026, 12, 7)))


class RankMetricsComputeTests(SimpleTestCase):
    """C03.4a: deterministic metrics; "not in the returned top 10" is never imputed and past depth 10 is unknown."""

    def test_diff_state_maps_every_movement_to_the_snapshot_diff_vocabulary(self):
        """C04.1b: entering/leaving the collected top 10 is `entered`/`left`, never `new`/`lost`."""
        observations = [
            observation(1, 1, EARLIER, 5), observation(2, 1, LATER, 2),            # improved
            observation(3, 2, EARLIER, 3), observation(4, 2, LATER, 7),            # declined
            observation(5, 3, EARLIER, 4), observation(6, 3, LATER, 4),            # unchanged
            observation(7, 4, EARLIER, None), observation(8, 4, LATER, 8),         # new → entered
            observation(9, 5, EARLIER, 6), observation(10, 5, LATER, None),        # lost → left
            observation(11, 6, EARLIER, None), observation(12, 6, LATER, None),    # not_in_top_10 → not_comparable
            observation(13, 7, LATER, 9, hour=2), observation(14, 7, LATER, 1),   # same-period duplicate only
        ]
        rows = compute([keyword(n) for n in range(1, 9)], observations)["keywords"]
        self.assertEqual([(row["movement"], row["diff_state"]) for row in rows],
                         [("improved", "improved"), ("declined", "declined"), ("unchanged", "unchanged"),
                          ("new", "entered"), ("lost", "left"), ("not_in_top_10", "not_comparable"),
                          ("no_baseline", "no_baseline"), (None, None)])

    def test_positions_buckets_movement_and_cannibalization(self):
        keywords = [keyword(n) for n in range(1, 8)]
        observations = [
            # 1: improved 5 → 2, two own URLs, the landing page is not the target.
            observation(1, 1, EARLIER, 5),
            observation(2, 1, LATER, 2, own=["https://www.rank.example.com/shoes-sale", "https://rank.example.com/shoes"],
                        target="https://rank.example.com/shoes"),
            # 2: lost 3 → not in top 10; a target without a landing page is not a mismatch.
            observation(3, 2, EARLIER, 3), observation(4, 2, LATER, None, target="https://rank.example.com/boots"),
            # 3: new; the target matches with host case and an empty path ignored.
            observation(5, 3, EARLIER, None), observation(6, 3, LATER, 8, own=["https://rank.example.com"],
                                                          target="HTTPS://Rank.Example.com/"),
            # 4: one period only (a same-period duplicate is not a baseline).
            observation(7, 4, LATER, 9, hour=2), observation(8, 4, LATER, 1, hour=7),
            # 5: declined 4 → 7.
            observation(9, 5, EARLIER, 4), observation(10, 5, LATER, 7),
            # 6: never observed. 7: out of the top 10 both times. 99: not one of these keywords.
            observation(11, 7, EARLIER, None), observation(12, 7, LATER, None), observation(13, 99, LATER, 1),
        ]
        result = compute(keywords, list(reversed(observations)))
        summary = result["summary"]
        self.assertEqual(result["method_version"], "rank-metrics-v1")
        self.assertEqual((summary["keywords_total"], summary["keywords_observed"], summary["keywords_not_yet_observed"]),
                         (7, 6, 1))
        self.assertEqual(summary["average_position"], {"value": "4.50", "keywords_in_top_10": 4,
                                                       "keywords_not_in_top_10": 2})
        self.assertEqual(summary["buckets"], {"1-3": 2, "4-10": 2, "11-20": None, "21-50": None, "51-100": None})
        self.assertEqual(summary["collected_depth"], 10)
        self.assertEqual(summary["movement"], {"new": 1, "lost": 1, "improved": 1, "declined": 1, "unchanged": 0,
                                               "not_in_top_10": 1, "no_baseline": 1})
        self.assertEqual(summary["cannibalization"], {"keywords_in_top_10": 4, "multiple_own_urls": 1,
                                                      "health_pct": "75.0", "keywords_with_target_url": 2,
                                                      "target_mismatch": 1})
        self.assertEqual(summary["latest_observed_at"], "2026-11-09T07:00:00+00:00")
        rows = {row["keyword_id"]: row for row in result["keywords"]}
        self.assertEqual([row["keyword_id"] for row in result["keywords"]], list(range(1, 8)))
        self.assertEqual({k: rows[1][k] for k in ("position", "previous_position", "position_change", "movement",
                                                  "landing_url", "own_url_count", "multiple_own_urls",
                                                  "target_mismatch", "period_start", "previous_period_start")},
                         {"position": 2, "previous_position": 5, "position_change": 3, "movement": "improved",
                          "landing_url": "https://www.rank.example.com/shoes-sale", "own_url_count": 2,
                          "multiple_own_urls": True, "target_mismatch": True, "period_start": "2026-11-09",
                          "previous_period_start": "2026-11-02"})
        self.assertEqual((rows[2]["movement"], rows[2]["position"], rows[2]["in_top_10"], rows[2]["landing_url"],
                          rows[2]["target_url"], rows[2]["target_mismatch"], rows[2]["position_change"]),
                         ("lost", None, False, None, "https://rank.example.com/boots", None, None))
        self.assertEqual((rows[3]["movement"], rows[3]["target_mismatch"]), ("new", False))
        self.assertEqual((rows[4]["movement"], rows[4]["position"], rows[4]["previous_position"]),
                         ("no_baseline", 1, None))
        self.assertEqual((rows[5]["movement"], rows[5]["position_change"]), ("declined", -3))
        self.assertEqual((rows[6]["movement"], rows[6]["in_top_10"], rows[6]["period_start"]), (None, None, None))
        self.assertEqual(rows[7]["movement"], "not_in_top_10")

        # Nothing observed: no averages or health, never 0 % or 100 %.
        empty = compute([keyword(1)], [])["summary"]
        self.assertEqual((empty["average_position"]["value"], empty["cannibalization"]["health_pct"],
                          empty["buckets"]["1-3"], empty["buckets"]["11-20"], empty["latest_observed_at"]),
                         (None, None, 0, None, None))
        # Decimal rounding, half up.
        self.assertEqual((_ratio(5, 3, "0.01"), _ratio(1, 8, "0.01"), _ratio(1, 0, "0.01")), ("1.67", "0.13", None))

    def test_serp_facts_from_the_latest_sample(self):
        """C03.6c: the latest sample's top 10 (ours and others), other features and AI Overview facts per keyword."""
        long_url = "https://rival.example/" + "a" * 600
        before = {**observation(1, 1, EARLIER, 3), "features": ["organic", "video"], "ai_overview": "absent",
                  "ai_overview_cited": None, "ai_overview_cited_hosts": [],
                  "competitors": [{"rank_group": 1, "rank_absolute": 1, "url": "https://old.example/",
                                   "domain": "old.example"}]}
        latest = {**observation(2, 1, LATER, 2), "features": ["organic", "people_also_ask", "ai_overview",
                                                                "featured_snippet", "people_also_ask"],
                  "ai_overview": "present_loaded", "ai_overview_cited": True,
                  "ai_overview_cited_hosts": ["rank.example.com"],
                  "competitors": [{"rank_group": 3, "rank_absolute": 4, "url": long_url, "domain": "rival.example"},
                                  {"rank_group": 1, "rank_absolute": 2, "url": "https://www.rival.example/x",
                                   "domain": "www.rival.example"},
                                  {"rank_group": 4, "rank_absolute": 5, "url": "https://shop.rival.example/",
                                   "domain": "shop.rival.example"}]}
        # Sampled but not in the top 10: other sites and the AI Overview state are still served.
        outside = {**observation(3, 2, LATER, None), "features": ["organic", "ai_overview"],
                   "ai_overview": "present_loaded", "ai_overview_cited": None, "ai_overview_cited_hosts": [],
                   "competitors": [{"rank_group": 1, "rank_absolute": 1, "url": "https://rival.example/",
                                    "domain": "rival.example"}]}
        result = compute([keyword(1), keyword(2, "boots"), keyword(3, "hats")], [before, latest, outside],
                         competitors=["rival.example"])
        rows = {row["keyword_id"]: row for row in result["keywords"]}
        self.assertEqual(result["configured_competitors"], ["rival.example"])
        self.assertEqual(rows[1]["serp"], {
            "results": [
                {"rank_group": 1, "rank_absolute": 2, "url": "https://www.rival.example/x",
                 "domain": "www.rival.example", "own": False, "configured_competitor": True},
                {"rank_group": 2, "rank_absolute": 1, "url": "https://rank.example.com/1", "domain": "rank.example.com",
                 "own": True, "configured_competitor": False},
                {"rank_group": 3, "rank_absolute": 4, "url": None, "domain": "rival.example", "own": False,
                 "configured_competitor": True},
                {"rank_group": 4, "rank_absolute": 5, "url": "https://shop.rival.example/",
                 "domain": "shop.rival.example", "own": False, "configured_competitor": False}],
            "features": ["featured_snippet", "people_also_ask"], "features_truncated": False,
            "ai_overview": {"state": "present_loaded", "cited": True, "cited_hosts": ["rank.example.com"]}})
        self.assertEqual((rows[2]["in_top_10"], [r["domain"] for r in rows[2]["serp"]["results"]],
                          rows[2]["serp"]["features"], rows[2]["serp"]["ai_overview"]),
                         (False, ["rival.example"], [], {"state": "present_loaded", "cited": None, "cited_hosts": []}))
        self.assertIsNone(rows[3]["serp"])  # Never sampled.
        many = {**latest, "features": [f"feature_{n:02d}" for n in range(45)]}
        facts = compute([keyword(1)], [many])["keywords"][0]["serp"]
        self.assertEqual((len(facts["features"]), facts["features_truncated"],
                          facts["results"][0]["configured_competitor"]), (40, True, False))

    def test_ctr_table_shape_and_visibility(self):
        """C03.4b1: the operator CTR table is validated strictly; visibility is CTR-weighted over observed keywords."""
        self.assertIsNone(parse_ctr_curve({}))
        self.assertIsNone(parse_ctr_curve(None))
        table = parse_ctr_curve(SYNTHETIC_CTR)
        self.assertEqual((table["confirmed"], table["source_url"], table["rates"][1], table["rates"][10]),
                         (False, None, Decimal("0.5"), Decimal("0.05")))
        sourced = parse_ctr_curve({**SYNTHETIC_CTR, "source_url": "https://ctr.example/table"})
        self.assertTrue(sourced["confirmed"])
        rates = dict(SYNTHETIC_RATES)
        bad = [[], {**SYNTHETIC_CTR, "extra": 1}, {k: v for k, v in SYNTHETIC_CTR.items() if k != "version"},
               {**SYNTHETIC_CTR, "version": " fixture"}, {**SYNTHETIC_CTR, "source": "  "},
               {**SYNTHETIC_CTR, "as_of": "2026-13-01"}, {**SYNTHETIC_CTR, "as_of": "2999-01-01"},
               {**SYNTHETIC_CTR, "source_url": "http://ctr.example/table"}, {**SYNTHETIC_CTR, "source_url": ""},
               {**SYNTHETIC_CTR, "rates": {**rates, "1": 0.5}}, {**SYNTHETIC_CTR, "rates": {**rates, "2": True}},
               {**SYNTHETIC_CTR, "rates": {**rates, "3": "1.5"}}, {**SYNTHETIC_CTR, "rates": {**rates, "1": "0"}},
               {**SYNTHETIC_CTR, "rates": {k: v for k, v in rates.items() if k != "10"}},
               {**SYNTHETIC_CTR, "rates": {**rates, "11": "0.01"}}, {**SYNTHETIC_CTR, "rates": {**rates, "4": "-0.1"}}]
        for value in bad:
            with self.subTest(value=value), self.assertRaises(ValidationError):
                parse_ctr_curve(value)

        keywords = [keyword(n) for n in range(1, 5)]
        # Latest positions: 1, 3, not in the returned top 10, never observed (excluded from the denominator).
        observations = [observation(1, 1, EARLIER, 4), observation(2, 1, LATER, 1), observation(3, 2, LATER, 3),
                        observation(4, 3, LATER, None)]
        result = compute(keywords, observations, ctr=table)
        # 100 × (0.5 + 0.3 + 0) / (3 × 0.5) = 53.33…
        self.assertEqual(result["summary"]["visibility"], {
            "method": "ctr-visibility-v1", "value_pct": "53.3", "reason": None, "keywords_observed": 3,
            "keywords_in_top_10": 2, "keywords_not_in_top_10": 1})
        self.assertEqual(result["ctr_table"], {"version": "fixture-1", "as_of": "2026-01-15",
                                               "source": "Synthetic test fixture", "source_url": None,
                                               "confirmed": False, "rates": SYNTHETIC_RATES})
        self.assertIn("visibility_pct", result["formula"])
        # Every observed keyword at position 1 is 100 %; observed but none in the top 10 is a computed 0.0.
        self.assertEqual(compute([keyword(1)], [observation(1, 1, LATER, 1)], ctr=table)["summary"]["visibility"]
                         ["value_pct"], "100.0")
        self.assertEqual(compute([keyword(1)], [observation(1, 1, LATER, None)], ctr=table)["summary"]["visibility"]
                         ["value_pct"], "0.0")
        # Without a table or an observed keyword: None with a reason, never 0.
        missing = compute(keywords, observations)
        self.assertEqual((missing["summary"]["visibility"]["value_pct"], missing["summary"]["visibility"]["reason"],
                          missing["ctr_table"]), (None, "ctr_table_missing", None))
        invalid = compute(keywords, observations, ctr_unavailable="ctr_table_invalid")["summary"]["visibility"]
        self.assertEqual((invalid["value_pct"], invalid["reason"]), (None, "ctr_table_invalid"))
        unobserved = compute([keyword(1)], [], ctr=table)["summary"]["visibility"]
        self.assertEqual((unobserved["value_pct"], unobserved["reason"]), (None, "no_observed_keywords"))

    def test_share_of_voice_host_rule_volumes_and_reasons(self):
        """C03.4b2: volume-weighted CTR share among us and configured competitor sites; www. = the bare host;
        each site's best rank per keyword; no volume = excluded and counted; every gap is None with a reason."""
        self.assertEqual([site_host(h) for h in ("WWW.Rival.Example.", "blog.rival.example", "www.com", None)],
                         ["rival.example", "blog.rival.example", "www.com", ""])
        sites, counts = competitor_sites(
            ["https://www.rival.example", "https://rival.example:8443", "https://shop.rival.example",
             "https://www.rank.example.com", "not an origin"], {"rank.example.com"})
        self.assertEqual((sites, counts), (["rival.example", "shop.rival.example"],
                                           {"configured": 5, "unavailable": 1, "excluded_as_own": 1}))
        for malformed in ("https://rival.example", [1], ["https://r.example"] * 51, None):
            self.assertEqual(competitor_sites(malformed, set()), ([], {"configured": 0, "unavailable": 0,
                                                                        "excluded_as_own": 0}))

        def labs(job_id, rows, location=2840, language="en", method="dataforseo-google-keyword-suggestions-v1"):
            return job_id, {"method": method, "collected_at": f"2026-11-0{job_id}T00:00:00+00:00",
                            "dimensions": {"location_code": location, "language_code": language},
                            "rows": [{"keyword": text, "search_volume": volume, "volume_updated_at": None}
                                     for text, volume in rows]}
        # Newest first: job 9 has no volume for shoes (job 8's applies) and a provider 0 for boots (a value).
        volumes = volume_index([
            labs(9, [("Running  Shoes", None), ("boots", 0)]), labs(8, [("running shoes", 1000), ("boots", 500)]),
            labs(7, [("sandals", 70)], language="tr"), labs(6, [("sandals", 80)], method="other-v1"),
            (5, None), (4, {"method": "dataforseo-google-keyword-suggestions-v1", "rows": "bad"})])
        self.assertEqual({key: (value["search_volume"], value["job_id"]) for key, value in volumes.items()},
                         {("running shoes", 2840, "en"): (1000, 8), ("boots", 2840, "en"): (0, 9),
                          ("sandals", 2840, "tr"): (70, 7)})

        table = parse_ctr_curve(SYNTHETIC_CTR)
        volumes = {("running shoes", 2840, "en"): {"search_volume": 1000}, ("boots", 2840, "en"): {"search_volume": 100}}
        keywords = [keyword(1, "Running Shoes"), keyword(2, "boots"), keyword(3, "sandals"), keyword(4, "socks")]
        first = observation(1, 1, LATER, 1)
        def stored(rank, domain):  # The shape `record_observation` stores.
            return {"rank_group": rank, "rank_absolute": rank, "url": f"https://{domain}/", "domain": domain}
        first["competitors"] = [stored(3, "rival.example"), stored(2, "www.rival.example"),
                                stored(4, "unlisted.example"), stored(5, "shop.rival.example")]
        older = observation(2, 2, EARLIER, None)
        older["competitors"] = [stored(1, "shop.rival.example")]  # Not the latest: ignored.
        second = observation(3, 2, LATER, None)
        second["competitors"] = [stored(1, "rival.example")]
        third = observation(4, 3, LATER, 1)  # Observed without a volume: excluded and counted.
        observations = [first, older, second, third]
        result = compute(keywords, observations, ctr=table, volumes=volumes, competitors=sites,
                         own_domain="rank.example.com")
        # Weights: us 1000 × 0.5 = 500; rival 1000 × 0.4 (best of 2 and 3) + 100 × 0.5 = 450; shop 1000 × 0.1 = 100.
        self.assertEqual(result["summary"]["share_of_voice"], {
            "method": "ctr-share-of-voice-v1", "reason": None, "competitors": 2, "keywords_observed": 3,
            "keywords_with_volume": 2, "keywords_without_volume": 1, "volume_source": "provider_estimate",
            "domains": [
                {"scope": "project", "domain": "rank.example.com", "share_pct": "47.6", "keywords_in_top_10": 1},
                {"scope": "competitor", "domain": "rival.example", "share_pct": "42.9", "keywords_in_top_10": 2},
                {"scope": "competitor", "domain": "shop.rival.example", "share_pct": "9.5", "keywords_in_top_10": 1}]})
        rows = {row["keyword_id"]: row for row in result["keywords"]}
        self.assertEqual((rows[1]["search_volume_estimate"], rows[3]["search_volume_estimate"]),
                         ({"search_volume": 1000}, None))
        self.assertIn("share_of_voice_pct", result["formula"])

        def reason(**options):
            share = compute(**{"keywords": keywords, "observations": observations, "ctr": table, "volumes": volumes,
                               "competitors": sites, **options})["summary"]["share_of_voice"]
            return share["reason"], share["domains"]
        self.assertEqual(reason(ctr=None), ("ctr_table_missing", []))
        self.assertEqual(reason(ctr=None, ctr_unavailable="ctr_table_invalid"), ("ctr_table_invalid", []))
        self.assertEqual(reason(competitors=[]), ("no_competitors", []))
        self.assertEqual(reason(observations=[]), ("no_observed_keywords", []))
        self.assertEqual(reason(volumes={}), ("no_keywords_with_volume", []))
        # Volumes of 0, or nobody in the returned top 10: no weight at all, never an even split or 100 %.
        self.assertEqual(reason(volumes={key: {"search_volume": 0} for key in volumes}), ("zero_denominator", []))
        self.assertEqual(reason(observations=[observation(5, 1, LATER, None)]), ("zero_denominator", []))

    def test_gsc_position_weighting_dedupe_precedence_and_reasons(self):
        """C03.4c: impression-weighted, property-wide, one source, never blended with the sampled rank."""
        d1, d2 = date(2026, 11, 1), date(2026, 11, 2)
        index = gsc_index([
            {"query": "shoes", "impressions": 100, "clicks": 5, "position": "3", "day": d1},
            # Same day, a query that normalizes alike: combined by impression weight.
            {"query": "Shoes  ", "impressions": 50, "clicks": 1, "position": "6", "day": d1},
            {"query": "shoes", "impressions": 50, "clicks": 2, "position": "2", "day": d2},
            # Skipped: no impressions, unusable positions, clicks above impressions, a blank query.
            {"query": "shoes", "impressions": 0, "clicks": 0, "position": "1", "day": d2},
            {"query": "shoes", "impressions": 10, "clicks": 0, "position": "0.5", "day": d2},
            {"query": "shoes", "impressions": 10, "clicks": 0, "position": "NaN", "day": d2},
            {"query": "shoes", "impressions": 10, "clicks": 0, "position": 1.0, "day": d2},
            {"query": "shoes", "impressions": 10, "clicks": 11, "position": "1", "day": d2},
            {"query": " ", "impressions": 10, "clicks": 0, "position": "1", "day": d2},
            # A CSV range row (no day) with no click count: clicks unknown, never 0.
            {"query": "boots", "impressions": 40, "clicks": None, "position": Decimal("7.12500000"), "day": None},
        ])
        # (100 × 3 + 50 × 6 + 50 × 2) / 200 = 3.50
        self.assertEqual(index["shoes"], {"position": "3.50", "impressions": 200, "clicks": 8, "days_with_query": 2})
        self.assertEqual(index["boots"], {"position": "7.13", "impressions": 40, "clicks": None,
                                          "days_with_query": None})
        self.assertEqual(set(index), {"shoes", "boots"})

        self.assertEqual(newest_job_per_day([(d1, 4), (d1, 9), (d2, 3), (d1, 7)]), {d1: 9, d2: 3})
        rows = list(api_report_rows([
            (d1, {"dimension": "query", "observations": [{"key": "shoes", "impressions": 1, "clicks": 0,
                                                          "position": "2"}, "junk"]}),
            (d1, {"dimension": "page", "observations": [{"key": "https://x.example/"}]}),
            (d2, None), (d2, ["not", "a", "report"]), (d2, {"dimension": "query", "observations": "x"}),
        ]))
        self.assertEqual(rows, [{"query": "shoes", "impressions": 1, "clicks": 0, "position": "2", "day": d1}])

        self.assertIsNone(pick_gsc_source(None, None))
        self.assertEqual((pick_gsc_source(d1, None), pick_gsc_source(None, d1), pick_gsc_source(d1, d1),
                          pick_gsc_source(d1, d2), pick_gsc_source(d2, d1)),
                         ("api_sync", "csv_import", "api_sync", "csv_import", "api_sync"))
        canonical = "https://rank.example.com"
        self.assertEqual(pick_gsc_connection([(5, canonical), (2, "https://alias.example.com")], canonical),
                         (5, canonical))
        self.assertEqual(pick_gsc_connection([(5, "https://b.example"), (2, "https://a.example")], canonical),
                         (2, "https://a.example"))
        self.assertIsNone(pick_gsc_connection([], canonical))

        # Join key: casefolded, whitespace collapsed. Python casefold is not Turkish-aware: dotted İ keeps a
        # combining dot and dotless ı stays distinct, so these do not join (known limit, pinned here).
        self.assertEqual(gsc_key(" Kadıköy\tEv  "), gsc_key("kadıköy ev"))
        self.assertNotEqual(gsc_key("İstanbul"), gsc_key("istanbul"))
        self.assertNotEqual(gsc_key("ISPARTA"), gsc_key("ısparta"))

        keywords = [keyword(1, "Shoes"), keyword(2, "boots", device="desktop"), keyword(3, "sandals")]
        observations = [observation(1, 1, LATER, 9)]
        # No source: the field is None per keyword and the summary carries the reason.
        bare = compute(keywords, observations)
        self.assertEqual(bare["summary"]["search_console"], {
            **gsc_unavailable("no_search_console_source"), "keywords_with_position": None,
            "keywords_without_position": None})
        self.assertEqual([row["gsc_position"] for row in bare["keywords"]], [None, None, None])
        scope = {**gsc_unavailable(None), "source": "api_sync", "connection_id": 4, "property": canonical}
        result = compute(keywords, observations, gsc=(scope, index))
        rows = {row["keyword"]: row for row in result["keywords"]}
        self.assertEqual(rows["Shoes"]["gsc_position"], {**index["shoes"], "reason": None})
        self.assertEqual(rows["sandals"]["gsc_position"], {"position": None, "impressions": None, "clicks": None,
                                                           "days_with_query": None, "reason": "not_in_stored_top_rows"})
        summary = result["summary"]
        self.assertEqual((summary["search_console"]["keywords_with_position"],
                          summary["search_console"]["keywords_without_position"],
                          summary["search_console"]["segmentation"], summary["search_console"]["device"]),
                         (2, 1, "property_wide", None))
        # Never blended: the sampled rank and its average stay 9 although GSC reads 3.50.
        self.assertEqual((rows["Shoes"]["position"], summary["average_position"]["value"]), (9, "9.00"))
        self.assertEqual(summary, {**bare["summary"], "search_console": summary["search_console"]})
        self.assertIn("gsc_position", result["formula"])
        self.assertIn("gsc_position_never_blended_with_sampled_rank", result["notes"])


@override_settings(STORAGES=TEST_STORAGES)
class RankMetricsApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("metrics-owner@example.com", password="test-password")
        self.stranger = users.create_user("metrics-stranger@example.com", password="test-password")
        for user in (self.owner, self.stranger):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Metrics org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Metrics project",
                                      canonical_origin="https://metrics.example.com")
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/metrics/"
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other metrics org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def track(self, project, user, text, tags=(), device="mobile"):
        return TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device=device, tags=list(tags), created_by=user)

    def observe(self, project, user, item, period, position):
        self.jobs += 1
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="rank_metrics_fixture", method_version="fixture",
                                    input_snapshot={"query": item.keyword},
                                    idempotency_key=f"metrics-{self.jobs}")
        landing = f"{project.canonical_origin}/{item.pk}" if position else ""
        return RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=datetime(period.year, period.month, period.day, 6, tzinfo=dt_timezone.utc),
            origin=project.canonical_origin, position=position, rank_absolute=position, landing_url=landing,
            own_results=[{"rank_group": position, "rank_absolute": position, "url": landing}] if position else [],
            ai_overview="absent")

    def test_viewer_reads_project_scoped_metrics_with_filters(self):
        shoes = self.track(self.project, self.owner, "shoes", tags=["Brand"])
        boots = self.track(self.project, self.owner, "boots", device="desktop")
        self.observe(self.project, self.owner, shoes, EARLIER, 6)
        self.observe(self.project, self.owner, shoes, LATER, 2)
        self.observe(self.project, self.owner, boots, LATER, None)
        theirs = self.track(self.other, self.stranger, "shoes")
        self.observe(self.other, self.stranger, theirs, LATER, 1)
        # A row filed under another project never counts for ours, even when it names our keyword.
        self.observe(self.other, self.stranger, shoes, date(2026, 11, 16), 1)

        viewer = get_user_model().objects.create_user("metrics-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        response = self.client_for(viewer).get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual((data["project_id"], data["filters"]), (self.project.pk, {"tag": None, "device": None}))
        self.assertEqual([row["keyword"] for row in data["keywords"]], ["boots", "shoes"])
        shoes_row = data["keywords"][1]
        self.assertEqual((shoes_row["position"], shoes_row["previous_position"], shoes_row["movement"],
                          shoes_row["period_start"]), (2, 6, "improved", "2026-11-09"))
        self.assertEqual(data["summary"]["average_position"], {"value": "2.00", "keywords_in_top_10": 1,
                                                               "keywords_not_in_top_10": 1})
        self.assertNotIn(b"other.example.com", response.content)

        tagged = self.client_for(viewer).get(self.url, {"tag": " brand "}).json()
        self.assertEqual(([row["keyword"] for row in tagged["keywords"]], tagged["filters"]["tag"]),
                         (["shoes"], "brand"))
        desktop = self.client_for(viewer).get(self.url, {"device": "desktop"}).json()
        self.assertEqual([row["keyword"] for row in desktop["keywords"]], ["boots"])
        # No matching keyword: the loader runs with no ids and serves no averages, never 0.
        none = self.client_for(viewer).get(self.url, {"tag": "missing"})
        self.assertEqual(none.status_code, 200, none.content)
        self.assertEqual((none.json()["keywords"], none.json()["summary"]["average_position"]["value"],
                          none.json()["summary"]["cannibalization"]["health_pct"]), ([], None, None))
        for bad in ("?tag=", "?device=tablet", "?extra=1", "?tag=a&tag=b", "?tag=" + "t" * 41):
            self.assertEqual(self.client_for(viewer).get(self.url + bad).status_code, 400, bad)

        # Another organization's owner cannot read this project; anonymous requests are refused.
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        other_url = (f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}"
                     "/rank-tracking/metrics/")
        self.assertEqual(self.client_for(viewer).get(other_url).status_code, 404)

    def test_serp_facts_are_read_from_this_projects_stored_observations(self):
        """C03.6c: the loader serves the stored competitors, features and AI Overview facts of our own latest sample;
        another project's observations and configured competitors never appear."""
        shoes = self.track(self.project, self.owner, "shoes")
        ProjectConfiguration.objects.create(project=self.project, competitor_origins=["https://rival.example"])
        ProjectConfiguration.objects.create(project=self.other, competitor_origins=["https://intruder.example"])
        self.observe(self.project, self.owner, shoes, EARLIER, 4)
        latest = self.observe(self.project, self.owner, shoes, LATER, 2)
        RankObservation.objects.filter(pk=latest.pk).update(
            features=["ai_overview", "local_pack", "organic"], ai_overview="present_loaded", ai_overview_cited=False,
            competitors=[{"rank_group": 1, "rank_absolute": 1, "url": "https://rival.example/a",
                          "domain": "rival.example"}])
        theirs = self.track(self.other, self.stranger, "shoes")
        foreign = self.observe(self.other, self.stranger, theirs, LATER, 1)
        filed_under_other = self.observe(self.other, self.stranger, shoes, date(2026, 11, 16), 1)
        RankObservation.objects.filter(pk__in=[foreign.pk, filed_under_other.pk]).update(
            features=["shopping"], competitors=[{"rank_group": 2, "rank_absolute": 2,
                                                 "url": "https://intruder.example/", "domain": "intruder.example"}])
        viewer = get_user_model().objects.create_user("metrics-serp-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)

        response = self.client_for(viewer).get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual(data["configured_competitors"], ["rival.example"])
        self.assertEqual(data["keywords"][0]["serp"], {
            "results": [{"rank_group": 1, "rank_absolute": 1, "url": "https://rival.example/a", "domain": "rival.example",
                         "own": False, "configured_competitor": True},
                        {"rank_group": 2, "rank_absolute": 2, "url": f"https://metrics.example.com/{shoes.pk}",
                         "domain": "metrics.example.com", "own": True, "configured_competitor": False}],
            "features": ["local_pack"], "features_truncated": False,
            "ai_overview": {"state": "present_loaded", "cited": False, "cited_hosts": []}})
        for private in (b"intruder.example", b"shopping", b"other.example.com"):
            self.assertNotIn(private, response.content)
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)

    def test_visibility_uses_the_operator_ctr_table(self):
        """C03.4b1: no table → None with a reason; a stored table is served and applied; a corrupted one is refused."""
        shoes = self.track(self.project, self.owner, "shoes")
        boots = self.track(self.project, self.owner, "boots")
        self.observe(self.project, self.owner, shoes, LATER, 2)
        self.observe(self.project, self.owner, boots, LATER, None)
        # Another project's row naming our keyword at position 1 never counts for ours.
        self.observe(self.other, self.stranger, shoes, date(2026, 11, 16), 1)
        viewer = get_user_model().objects.create_user("metrics-ctr-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        client = self.client_for(viewer)

        data = client.get(self.url).json()
        self.assertEqual((data["ctr_table"], data["summary"]["visibility"]["value_pct"],
                          data["summary"]["visibility"]["reason"]), (None, None, "ctr_table_missing"))

        fixture = dict(encrypted_credentials="v1:fixture", enabled=False, locations={"2840": "US"},
                       languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.01"),
                       monthly_exposure_usd=Decimal("10"), reviewed_until=timezone.now() + timedelta(days=5))
        with self.assertRaises(ValidationError):
            SerpConfiguration.objects.create(**fixture, ctr_curve={**SYNTHETIC_CTR, "rates": {"1": "0.5"}})
        config = SerpConfiguration.objects.create(
            **fixture, ctr_curve={**SYNTHETIC_CTR, "source_url": "https://ctr.example/table"})
        # SERP is disabled: visibility still reads stored observations. 100 × (0.4 + 0) / (2 × 0.5) = 40.0
        data = client.get(self.url).json()
        self.assertEqual(data["summary"]["visibility"], {
            "method": "ctr-visibility-v1", "value_pct": "40.0", "reason": None, "keywords_observed": 2,
            "keywords_in_top_10": 1, "keywords_not_in_top_10": 1})
        self.assertEqual((data["ctr_table"]["confirmed"], data["ctr_table"]["source_url"], data["ctr_table"]["rates"]),
                         (True, "https://ctr.example/table", SYNTHETIC_RATES))

        SerpConfiguration.objects.filter(pk=config.pk).update(ctr_curve={**SYNTHETIC_CTR, "rates": {"1": 0.5}})
        response = client.get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual((response.json()["ctr_table"], response.json()["summary"]["visibility"]["value_pct"],
                          response.json()["summary"]["visibility"]["reason"]), (None, None, "ctr_table_invalid"))
        self.assertEqual(response.json()["summary"]["share_of_voice"]["reason"], "ctr_table_invalid")

    def labs_job(self, project, user, origin, rows, key):
        # Stored evidence of a past paid job: `save()` re-validates against a live provider review, so insert directly.
        [job] = JobRun.objects.bulk_create([JobRun(
            organization=project.organization, project=project, actor=user, handler="discover_external_keywords",
            method_version="dataforseo-google-keyword-suggestions-v1", idempotency_key=key,
            input_snapshot={"engine": "google", "seed": "footwear", "location_code": 2840, "language_code": "en",
                            "origin": origin, "max_cost_usd": "0.05"},
            config_snapshot={"provider": "dataforseo", "configuration_id": 1, "revision": 1,
                             "estimated_task_cost_usd": "0.02", "limit": 20, "location_label": "US",
                             "language_label": "English", "review_reference": "P3A12-fixture",
                             "budget_month": "2026-11"})])
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED, output={
            "method": "dataforseo-google-keyword-suggestions-v1", "collected_at": "2026-11-01T00:00:00+00:00",
            "dimensions": {"engine": "google", "seed": "footwear", "location_code": 2840, "language_code": "en",
                           "origin": origin},
            "rows": [{"keyword": text, "search_volume": volume, "volume_updated_at": "2026-10-30T00:00:00+00:00"}
                     for text, volume in rows]})
        return job

    def test_share_of_voice_reads_only_this_projects_volumes_and_competitors(self):
        """C03.4b2: volumes come from this project's own keyword-discovery evidence (origin still ours) and the
        competitors from its own configuration; another project's volumes, competitors and observations never count."""
        SerpConfiguration.objects.create(
            encrypted_credentials="v1:fixture", enabled=False, locations={"2840": "US"}, languages={"en": "English"},
            estimated_task_cost_usd=Decimal("0.01"), monthly_exposure_usd=Decimal("10"),
            reviewed_until=timezone.now() + timedelta(days=5), ctr_curve=SYNTHETIC_CTR)
        shoes = self.track(self.project, self.owner, "shoes")
        boots = self.track(self.project, self.owner, "boots")
        viewer = get_user_model().objects.create_user("metrics-sov-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        client = self.client_for(viewer)
        self.observe(self.project, self.owner, shoes, LATER, 1)
        # No configuration row yet: no competitors, never 100 % for us.
        share = client.get(self.url).json()["summary"]["share_of_voice"]
        self.assertEqual((share["reason"], share["domains"], share["competitor_origins"]),
                         ("no_competitors", [], {"configured": 0, "unavailable": 0, "excluded_as_own": 0}))

        ProjectConfiguration.objects.create(project=self.project, competitor_origins=[
            "https://www.rival.example", "https://rival.example", "https://www.metrics.example.com"])
        ProjectConfiguration.objects.create(project=self.other, competitor_origins=["https://intruder.example"])
        RankObservation.objects.filter(keyword=shoes).update(competitors=[
            {"rank_group": 2, "rank_absolute": 2, "url": "https://rival.example/a", "domain": "rival.example"},
            {"rank_group": 3, "rank_absolute": 3, "url": "https://intruder.example/", "domain": "intruder.example"}])
        share = client.get(self.url).json()["summary"]["share_of_voice"]
        self.assertEqual((share["reason"], share["competitors"], share["competitor_origins"]),
                         ("no_keywords_with_volume", 1, {"configured": 3, "unavailable": 0, "excluded_as_own": 1}))

        # Another project's volume for the same keyword and market, and a job of ours for an origin no longer ours.
        self.labs_job(self.other, self.stranger, "https://other.example.com", [("shoes", 9000)], "labs-other-1")
        self.labs_job(self.project, self.owner, "https://retired.example.com", [("shoes", 7000)], "labs-retired-1")
        share = client.get(self.url).json()["summary"]["share_of_voice"]
        self.assertEqual(share["reason"], "no_keywords_with_volume")

        job = self.labs_job(self.project, self.owner, "https://metrics.example.com",
                            [("Shoes", 1000), ("boots", 400)], "labs-ours-1")
        theirs = self.track(self.other, self.stranger, "shoes")
        self.observe(self.other, self.stranger, theirs, LATER, 1)
        self.observe(self.other, self.stranger, boots, date(2026, 11, 16), 1)  # Filed under the other project.
        response = client.get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        # Us 1000 × 0.5 = 500, rival 1000 × 0.4 = 400; boots has a volume but no observation of ours.
        self.assertEqual(data["summary"]["share_of_voice"]["domains"], [
            {"scope": "project", "domain": "metrics.example.com", "share_pct": "55.6", "keywords_in_top_10": 1},
            {"scope": "competitor", "domain": "rival.example", "share_pct": "44.4", "keywords_in_top_10": 1}])
        self.assertEqual((data["summary"]["share_of_voice"]["keywords_observed"],
                          data["summary"]["share_of_voice"]["keywords_with_volume"]), (1, 1))
        rows = {row["keyword"]: row for row in data["keywords"]}
        self.assertEqual(rows["shoes"]["search_volume_estimate"], {
            "search_volume": 1000, "job_id": job.pk, "collected_at": "2026-11-01T00:00:00+00:00",
            "volume_updated_at": "2026-10-30T00:00:00+00:00", "estimate_source": "provider_estimate"})
        self.assertEqual(rows["boots"]["search_volume_estimate"]["search_volume"], 400)
        self.assertNotIn(b"intruder.example", response.content)
        self.assertNotIn(b"9000", response.content)
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)

    def gsc_connection(self, project, user):
        return create_connection(
            project=project, user=user, provider="google_search_console", external_property_id=project.canonical_origin,
            capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles")

    def gsc_csv(self, connection, user, rows, start, end):
        job = queue_search_console_csv_import(connection=connection, user=user, date_start=start, date_end=end,
                                              content=("Top queries,Clicks,Impressions,CTR,Position\n" + rows).encode())
        self.assertTrue(execute_job(job.pk))

    def gsc_day(self, connection, grant, day, rows, key, start_row=0):
        # Stored API evidence of a past sync: insert directly, as `save()` re-checks the live grant and running job.
        [job] = JobRun.objects.bulk_create([JobRun(
            organization=connection.project.organization, project=connection.project, actor=self.owner,
            handler="sync_search_console", method_version="search-console-api-v1", idempotency_key=key,
            input_snapshot={"connection_id": connection.pk, "grant_id": grant.pk, "day": day.isoformat(),
                            "dimensions": ["query"]},
            config_snapshot={"grant_revision": grant.revision, "property_id": connection.external_property_id})])
        SearchAnalyticsPageSnapshot.objects.bulk_create([SearchAnalyticsPageSnapshot(
            project=connection.project, connection=connection, grant=grant, job=job,
            external_property_id=connection.external_property_id, day=day, dimension="query", start_row=start_row,
            result={"dimension": "query", "day": day.isoformat(), "aggregation": "byProperty",
                    "source_coverage": "top_rows_only", "approved_origins": [], "start_row": start_row,
                    "rows_returned": len(rows), "omitted_pages": 0, "truncated": False, "next_start_row": None,
                    "observations": [{"key": query, "clicks": clicks, "impressions": impressions,
                                      "ctr": "0.1", "position": position}
                                     for query, clicks, impressions, position in rows]})])
        return job

    @override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/csv"}),
                       GOOGLE_OAUTH_CLIENT_ID="fixture-client", GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                       GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
    def test_gsc_position_joins_only_this_projects_property_wide_query_rows(self):
        """C03.4c: CSV until a later API window exists, newest sync job per day, 28-day window, property-wide (the
        device filter does not change it), never blended; another project's rows for the same query never join."""
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        shoes = self.track(self.project, self.owner, "shoes")
        self.track(self.project, self.owner, "Running Shoes", device="desktop")
        self.observe(self.project, self.owner, shoes, LATER, 2)
        viewer = get_user_model().objects.create_user("metrics-gsc-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        client = self.client_for(viewer)

        def read(**params):
            response = client.get(self.url, params)
            self.assertEqual(response.status_code, 200, response.content)
            data = response.json()
            return data["summary"]["search_console"], {row["keyword"]: row for row in data["keywords"]}, data

        scope, rows, _ = read()
        self.assertEqual((scope["reason"], rows["shoes"]["gsc_position"]), ("no_search_console_source", None))

        today = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date()
        # Another project's evidence for the same query at position 1.
        theirs = self.gsc_connection(self.other, self.stranger)
        self.gsc_csv(theirs, self.stranger, "shoes,90,100,90%,1\n", today - timedelta(days=12), today - timedelta(days=6))
        connection = self.gsc_connection(self.project, self.owner)
        scope, rows, _ = read()
        self.assertEqual((scope["reason"], scope["connection_id"], rows["shoes"]["gsc_position"]),
                         ("no_query_evidence", None, None))

        csv_end = today - timedelta(days=10)
        self.gsc_csv(connection, self.owner, "shoes,10,100,10%,4\n", csv_end - timedelta(days=6), csv_end)
        scope, rows, _ = read()
        self.assertEqual((scope["reason"], scope["source"], scope["connection_id"], scope["property"], scope["start"],
                          scope["end"], scope["days_with_report"]),
                         (None, "csv_import", connection.pk, "https://metrics.example.com",
                          (csv_end - timedelta(days=6)).isoformat(), csv_end.isoformat(), None))
        self.assertEqual(rows["shoes"]["gsc_position"], {"position": "4.00", "impressions": 100, "clicks": 10,
                                                         "days_with_query": None, "reason": None})
        self.assertEqual(rows["Running Shoes"]["gsc_position"]["reason"], "not_in_stored_top_rows")

        grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=connection.external_property_id,
            selected_site_url="https://metrics.example.com/")
        end = today - timedelta(days=4)
        self.gsc_day(connection, grant, end - timedelta(days=28), [("shoes", 1, 1000, "99")], "gsc-old")  # Outside.
        self.gsc_day(connection, grant, end - timedelta(days=1), [("shoes", 1, 100, "3")], "gsc-a")
        # A later re-sync of the same day replaces job a; both of its pages are read.
        resync = self.gsc_day(connection, grant, end - timedelta(days=1),
                              [("shoes", 1, 50, "2"), ("Running Shoes", 0, 10, "8")], "gsc-b")
        SearchAnalyticsPageSnapshot.objects.bulk_create([SearchAnalyticsPageSnapshot(
            project=self.project, connection=connection, grant=grant, job=resync,
            external_property_id=connection.external_property_id, day=end - timedelta(days=1), dimension="query",
            start_row=100, result={"dimension": "query", "observations": [
                {"key": "running   shoes", "clicks": 1, "impressions": 30, "ctr": "0.03", "position": "5"}]})])
        self.gsc_day(connection, grant, end, [("shoes", 3, 150, "4")], "gsc-c")
        scope, rows, data = read()
        self.assertEqual((scope["source"], scope["start"], scope["end"], scope["window_days"],
                          scope["days_with_report"], scope["timezone"], scope["coverage"], scope["segmentation"],
                          scope["country"], scope["device"], scope["other_properties_with_query_evidence"]),
                         ("api_sync", (end - timedelta(days=27)).isoformat(), end.isoformat(), 28, 2,
                          "America/Los_Angeles", "top_rows_only", "property_wide", None, None, 0))
        # (50 × 2 + 150 × 4) / 200 = 3.50; job a and the out-of-window day are never read.
        self.assertEqual(rows["shoes"]["gsc_position"], {"position": "3.50", "impressions": 200, "clicks": 4,
                                                         "days_with_query": 2, "reason": None})
        # (10 × 8 + 30 × 5) / 40 = 5.75
        running = {"position": "5.75", "impressions": 40, "clicks": 1, "days_with_query": 1, "reason": None}
        self.assertEqual(rows["Running Shoes"]["gsc_position"], running)
        self.assertEqual((rows["shoes"]["position"], data["summary"]["average_position"]["value"]), (2, "2.00"))
        self.assertEqual((scope["keywords_with_position"], scope["keywords_without_position"]), (2, 0))
        # The device filter narrows the keyword list only; the GSC value stays property-wide.
        _, desktop, _ = read(device="desktop")
        self.assertEqual((list(desktop), desktop["Running Shoes"]["gsc_position"]), (["Running Shoes"], running))
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)

    @override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/csv"}),
                       GOOGLE_OAUTH_CLIENT_ID="fixture-client", GOOGLE_OAUTH_CLIENT_SECRET="fixture-secret",
                       GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
    def test_gsc_candidates_propose_this_projects_untracked_queries_for_one_market(self):
        """C03.6d1: the C03.4c source choice, the most-impressions spelling, tracked and untrackable queries left out
        and counted, viewer read, another project's queries never proposed."""
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.track(self.project, self.owner, "Tracked  One")
        viewer = get_user_model().objects.create_user("metrics-cand-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        client = self.client_for(viewer)
        url = self.url.replace("metrics/", "gsc-candidates/")
        market = {"location_code": "2840", "language_code": "en", "device": "mobile"}

        empty = client.get(url, market).json()
        self.assertEqual((empty["search_console"]["reason"], empty["candidates"], empty["remaining_capacity"]),
                         ("no_search_console_source", [], 499))
        today = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date()
        self.gsc_csv(self.gsc_connection(self.other, self.stranger), self.stranger, "secret query,9,900,1%,1\n",
                     today - timedelta(days=12), today - timedelta(days=6))
        connection = self.gsc_connection(self.project, self.owner)
        grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner, scope=SCOPE,
            verified_at=timezone.now(), encrypted_refresh_token="v1:fixture-ciphertext",
            state=GoogleOAuthGrant.State.ACTIVE, selected_property_id=connection.external_property_id,
            selected_site_url="https://metrics.example.com/")
        end = today - timedelta(days=4)
        self.gsc_day(connection, grant, end - timedelta(days=1), [("Running Shoes", 1, 30, "5")], "cand-a")
        self.gsc_day(connection, grant, end, [("running  shoes", 2, 50, "3"), ("site:metrics.example.com", 0, 40, "2"),
                                              ("tracked one", 0, 100, "1"), ("Boots", 0, 50, "7"),
                                              ("no impressions", 0, 0, "1")], "cand-b")
        data = client.get(url, market).json()
        self.assertEqual((data["method"], data["search_console"]["source"], data["search_console"]["connection_id"],
                          data["market"]), ("gsc-keyword-candidates-v1", "api_sync", connection.pk,
                                            {"location_code": 2840, "language_code": "en", "device": "mobile"}))
        # (30 × 5 + 50 × 3) / 80 = 3.75; the spelling with the most impressions is proposed, whitespace collapsed.
        self.assertEqual(data["candidates"], [
            {"keyword": "running shoes", "position": "3.75", "impressions": 80, "clicks": 3, "days_with_query": 2},
            {"keyword": "Boots", "position": "7.00", "impressions": 50, "clicks": 0, "days_with_query": 1}])
        self.assertEqual((data["candidates_total"], data["truncated"], data["excluded_already_tracked"],
                          data["excluded_invalid"], data["remaining_capacity"]), (2, False, 1, 1, 499))
        self.assertNotIn(b"secret query", client.get(url, market).content)
        # Tracked only on mobile: the desktop import proposes it.
        desktop = client.get(url, {**market, "device": "desktop"}).json()
        self.assertEqual(([row["keyword"] for row in desktop["candidates"]], desktop["excluded_already_tracked"]),
                         (["tracked one", "running shoes", "Boots"], 0))
        rows = [{"query": "a", "impressions": 5, "clicks": 0, "position": "1", "day": None},
                {"query": "b", "impressions": 9, "clicks": 0, "position": "1", "day": None}]
        self.assertEqual(gsc_candidates(rows, set(), limit=1), ([
            {"keyword": "b", "position": "1.00", "impressions": 9, "clicks": 0, "days_with_query": None}],
            {"candidates_total": 2, "truncated": True, "excluded_already_tracked": 0, "excluded_invalid": 0}))
        for bad in ({k: v for k, v in market.items() if k != "device"}, {**market, "location_code": "02840"},
                    {**market, "device": "tablet"}, {**market, "language_code": "EN"}, {**market, "extra": "1"}):
            self.assertEqual(client.get(url, bad).status_code, 400, bad)
        self.assertEqual(self.client_for(self.stranger).get(url, market).status_code, 404)

    def publication_job(self, project, user, status=JobStatus.SUCCEEDED, operation="reviewed_python_patch_publication",
                        created_at=None):
        self.jobs += 1
        # Stored-row fixture: the repository handler validates a real grant on save, so the publication fields are
        # written with update(), as a finished publication job stores them.
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="rank_metrics_fixture", method_version="fixture",
                                    input_snapshot={"fixture": True}, idempotency_key=f"publication-{self.jobs}")
        JobRun.objects.filter(pk=job.pk).update(
            handler="analyze_repository", status=status, input_snapshot={"operation": operation},
            output={"publication": {"pull_request": {"number": 4242, "url": "https://github.com/acme/secret-repo/pull/4242",
                                                     "draft": True}, "merge": "not_authorized",
                                    "deployment": "not_authorized"}},
            **({"created_at": created_at} if created_at else {}))
        job.refresh_from_db()
        return job

    def test_history_serves_one_keywords_points_and_draft_pr_markers_of_this_project_only(self):
        """C03.6f1: viewer read of one tracked keyword; another project's keyword, observations and publication jobs
        never appear; failed, other-operation or older publication jobs are not markers; no PR number or URL."""
        shoes = self.track(self.project, self.owner, "shoes")
        self.observe(self.project, self.owner, shoes, EARLIER, 9)
        newest_in_period = self.observe(self.project, self.owner, shoes, EARLIER, 6)
        self.observe(self.project, self.owner, shoes, LATER, None)
        theirs = self.track(self.other, self.stranger, "shoes")
        self.observe(self.other, self.stranger, theirs, LATER, 1)
        self.observe(self.other, self.stranger, shoes, date(2026, 11, 16), 1)
        marker = self.publication_job(self.project, self.owner)
        self.publication_job(self.project, self.owner, status=JobStatus.FAILED)
        self.publication_job(self.project, self.owner, operation="reviewed_python_patch_checks")
        self.publication_job(self.project, self.owner, created_at=datetime(2026, 10, 1, tzinfo=dt_timezone.utc))
        self.publication_job(self.other, self.stranger)
        viewer = get_user_model().objects.create_user("metrics-history-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        url = self.url.replace("metrics/", "history/")

        response = self.client_for(viewer).get(url, {"keyword_id": shoes.pk})
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual((data["project_id"], data["method"], data["keyword"]["keyword_id"], data["schedule"]),
                         (self.project.pk, "rank-history-v1", shoes.pk,
                          {"cadence": "weekly", "interval_days": 7, "source": "default", "enabled": False}))
        self.assertEqual([(p["period_start"], p["position"], p["observation_id"]) for p in data["points"]],
                         [("2026-11-02", 6, newest_in_period.pk), ("2026-11-09", None, data["points"][1]["observation_id"])])
        current = period_start(timezone.now(), "weekly").date()
        self.assertEqual((data["current_period_start"], data["trailing_gap"], data["truncated"]),
                         (current.isoformat(), (current - LATER).days > 7, False))
        self.assertEqual(data["events"], [{"kind": "repository_draft_pr_opened", "job_id": marker.pk,
                                           "created_at": marker.created_at.isoformat()}])
        self.assertEqual((data["events_truncated"], data["event_sources"]),
                         (False, {"repository_draft_pr": "stored", "merge": "not_stored", "deploy": "not_stored"}))
        for private in (b'"number"', b"/pull/", b"secret-repo", b"other.example.com", b"not_authorized"):
            self.assertNotIn(private, response.content)

        for bad in ({}, {"keyword_id": "abc"}, {"keyword_id": "0"}, {"keyword_id": "1" * 19},
                    {"keyword_id": shoes.pk, "extra": "1"}):
            self.assertEqual(self.client_for(viewer).get(url, bad).status_code, 400, bad)
        self.assertEqual(self.client_for(viewer).get(url + f"?keyword_id={shoes.pk}&keyword_id={shoes.pk}").status_code,
                         400)
        self.assertEqual(self.client_for(viewer).get(url, {"keyword_id": theirs.pk}).status_code, 404)
        self.assertEqual(self.client_for(self.stranger).get(url, {"keyword_id": shoes.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"keyword_id": shoes.pk}).status_code, 401)
