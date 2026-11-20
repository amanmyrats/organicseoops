import hashlib
import json
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone
from django.utils.http import http_date

from config.artifacts import save_private_artifact
from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import project_artifact_scope
from tenancy.customer_artifact_barrier import project_artifact_barrier
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import ai_readiness, findings, llms_txt
from .models import (Artifact, CrawlPageSnapshot, CrawlRun, Finding, JobRun, JobStatus, RenderAttempt,
                     RenderedPageSnapshot, SiteHealthCustomIssue, SiteHealthSegment, SiteHealthSnapshot,
                     SiteHealthSuppression)
from .renderer import METHOD_VERSION as RENDER_METHOD_VERSION
from .site_health_custom import MAX_CUSTOM_ISSUES, custom_issue_rows, matches, normalize_conditions, page_facts
from .site_health import (AREAS, CRAWL_ISSUES, EXCLUDED_SOURCES, LISTED_ISSUES, MAX_SEGMENTS, MAX_URLS_PER_ISSUE,
                          METHOD_VERSION, SOURCE_FAMILY_AREAS, _crawl_inputs, band, build_site_health_snapshot,
                          checks_not_run, compare_health, compute_health, effective_health, methodology, normalize_path_prefix,
                          segment_matcher, snapshot_detail, snapshot_summary)


A, B, C, D = (f"https://site.example.com/{name}" for name in "abcd")
COMPLETE, PARTIAL = "complete_for_crawl_scope", "partial"


class SiteHealthFormulaTests(SimpleTestCase):
    def test_error_warning_and_notice_weights(self):
        result = compute_health(pages=[A, B, C, D], coverage_state=COMPLETE, issues={
            "observed_http_error_candidate": [A],          # error: A scores 0
            "raw_title_short_candidate": [B],              # warning: B scores 0.5
            "raw_meta_description_short_candidate": [C],   # notice: C scores 1
        })
        self.assertEqual(result["score"], round(100 * (0 + 0.5 + 1 + 1) / 4))
        self.assertEqual(result["band"], "needs_work")
        self.assertEqual((result["pages_with_errors"], result["pages_with_warnings_only"]), (1, 1))
        self.assertEqual(result["issues"][0]["issue_type"], "observed_http_error_candidate")

    def test_worst_issue_per_url_counts_once(self):
        result = compute_health(pages=[A, B], coverage_state=COMPLETE, issues={
            "observed_http_error_candidate": [A], "raw_title_missing_candidate": [A],
            "observed_redirect_chain_candidate": [A, A]})
        self.assertEqual(result["score"], 50)
        redirect = next(row for row in result["issues"] if row["issue_type"] == "observed_redirect_chain_candidate")
        self.assertEqual(redirect["affected_urls"], 1)

    def test_notices_only_keep_a_perfect_score(self):
        result = compute_health(pages=[A], coverage_state=COMPLETE,
                                issues={"weakly_connected_candidate": [A], "pagination_variant_candidate": [A]})
        self.assertEqual((result["score"], result["band"]), (100, "excellent"))

    def test_suppressed_issues_are_excluded_by_url_or_type(self):
        issues = {"observed_http_error_candidate": [A, B], "raw_title_short_candidate": [C]}
        by_url = compute_health(pages=[A, B, C], coverage_state=COMPLETE, issues=issues,
                                suppressed=[("observed_http_error_candidate", A)])
        self.assertEqual(by_url["score"], round(100 * (1 + 0 + 0.5) / 3))
        row = next(row for row in by_url["issues"] if row["issue_type"] == "observed_http_error_candidate")
        self.assertEqual((row["affected_urls"], row["active_urls"], row["suppressed_urls"]), (2, 1, 1))
        by_type = compute_health(pages=[A, B, C], coverage_state=COMPLETE, issues=issues,
                                 suppressed=[("observed_http_error_candidate", None)])
        self.assertEqual(by_type["score"], round(100 * 2.5 / 3))
        self.assertEqual(by_type["suppressed"], [["observed_http_error_candidate", None]])

    def test_partial_coverage_skips_complete_only_checks_and_is_recorded(self):
        issues = {"exact_raw_html_duplicate_candidate": [A], "orphan_relative_to_complete_crawl_candidate": [B]}
        partial = compute_health(pages=[A, B], coverage_state=PARTIAL, issues=issues)
        self.assertEqual(partial["score"], 100)
        self.assertEqual(partial["issues"], [])
        self.assertIn("exact_raw_html_duplicate_candidate", partial["checks_not_run"])
        self.assertIn("orphan_relative_to_complete_crawl_candidate", partial["checks_not_run"])
        complete = compute_health(pages=[A, B], coverage_state=COMPLETE, issues=issues)
        self.assertEqual(complete["score"], 50)
        self.assertEqual(complete["checks_not_run"], [])

    def test_no_evaluated_pages_is_not_scored_and_unknown_coverage_fails(self):
        result = compute_health(pages=[], coverage_state=COMPLETE, issues={"observed_http_error_candidate": [A]})
        self.assertIsNone(result["score"])
        self.assertEqual(result["band"], "not_scored")
        self.assertTrue(all(area["state"] == "not_evaluated" for area in result["areas"].values()))
        with self.assertRaises(ValidationError):
            compute_health(pages=[A], coverage_state="unavailable", issues={})

    def test_issues_on_unevaluated_urls_are_listed_not_scored(self):
        result = compute_health(pages=[A], coverage_state=COMPLETE, issues={"high_variant_count_candidate": [D]})
        self.assertEqual(result["score"], 100)
        self.assertEqual(result["issues"][0]["unscored_urls"], 1)

    def test_area_scores_and_areas_without_crawl_checks(self):
        result = compute_health(pages=[A, B], coverage_state=COMPLETE, not_run=ai_readiness.ISSUE_TYPES,
                                issues={"schema_invalid_syntax_candidate": [A]})
        self.assertEqual(result["areas"]["schema"], {"state": "evaluated", "score": 50, "band": "needs_work"})
        self.assertEqual(result["areas"]["crawlability"]["score"], 100)
        for area in ("https_tls", "performance", "ai_readiness"):
            self.assertEqual(result["areas"][area]["state"], "not_evaluated")
            self.assertIsNone(result["areas"][area]["score"])

    def test_uncatalogued_issue_types_are_rejected(self):
        with self.assertRaises(ValidationError):
            compute_health(pages=[A], coverage_state=COMPLETE, issues={"made_up_candidate": [A]})
        with self.assertRaises(ValidationError):  # listed but not crawl-bound
            compute_health(pages=[A], coverage_state=COMPLETE, issues={"poor_crux_field_lcp_candidate": [A]})

    def test_bands_and_url_bound(self):
        self.assertEqual([band(value) for value in (0, 30, 31, 70, 71, 90, 91, 100, None)],
                         ["poor", "poor", "needs_work", "needs_work", "good", "good", "excellent", "excellent",
                          "not_scored"])
        urls = [f"https://site.example.com/p{index}" for index in range(150)]
        row = compute_health(pages=urls, coverage_state=COMPLETE,
                             issues={"raw_title_missing_candidate": urls})["issues"][0]
        self.assertEqual((len(row["urls"]), row["affected_urls"], row["urls_truncated"]), (100, 150, True))


def stored(crawl_run_id, *, pages, issues, coverage_state=COMPLETE, project_id=1, method=METHOD_VERSION,
           not_run=(), legacy=False):
    """An unsaved snapshot shaped exactly like `build_site_health_snapshot` stores it.

    `legacy` stores it the way snapshots were stored before C02.2a: without `checks_run`.
    """
    result = compute_health(pages=pages, issues=issues, coverage_state=coverage_state, not_run=not_run)
    coverage = {"state": coverage_state, "pages_evaluated": result["pages_evaluated"],
                "evaluated_urls": sorted(set(pages)), "checks_not_run": result["checks_not_run"]}
    if not legacy:
        coverage["checks_run"] = result["checks_run"]
    return SiteHealthSnapshot(pk=crawl_run_id, project_id=project_id,
        crawl_run=CrawlRun(pk=crawl_run_id, project_id=project_id, completed_at=timezone.now()),
        method_version=method, score=result["score"], band=result["band"], issues=result["issues"],
        areas=result["areas"], coverage=coverage)


class SiteHealthCompareTests(SimpleTestCase):
    def rows(self, result):
        return {row["issue_type"]: row for row in result["issue_types"]}

    def test_new_fixed_and_persisting_per_issue_type(self):
        base = stored(1, pages=[A, B, C], issues={"observed_http_error_candidate": [A, B],
                                                  "raw_title_short_candidate": [C]})
        target = stored(2, pages=[A, B, C], issues={"observed_http_error_candidate": [B, C]})
        result = compare_health(base, target)
        rows = self.rows(result)
        errors = rows["observed_http_error_candidate"]
        self.assertEqual((errors["new_urls"], errors["fixed_urls"], errors["persisting"]), ([C], [A], 1))
        self.assertEqual((errors["base_affected"], errors["target_affected"], errors["state"]), (2, 2, "compared"))
        self.assertEqual(rows["raw_title_short_candidate"]["fixed_urls"], [C])
        self.assertEqual(result["totals"], {"new": 1, "fixed": 2, "not_reevaluated": 0, "persisting": 1})
        self.assertEqual(result["score_change"], target.score - base.score)
        self.assertTrue(result["exact"])
        self.assertEqual(list(rows), ["observed_http_error_candidate", "raw_title_short_candidate"])

    def test_issue_on_url_the_target_did_not_evaluate_is_not_fixed(self):
        base = stored(1, pages=[A, B], issues={"raw_title_missing_candidate": [A, B]})
        target = stored(2, pages=[A, D], coverage_state=PARTIAL, issues={"raw_title_missing_candidate": [D]})
        row = self.rows(compare_health(base, target))["raw_title_missing_candidate"]
        self.assertEqual((row["fixed_urls"], row["not_reevaluated_urls"], row["new_urls"]), ([A], [B], [D]))
        self.assertEqual(row["new_on_unevaluated_base_urls"], 1)  # D is a newly crawled page, not a regression

    def test_complete_coverage_checks_on_a_partial_crawl_are_not_comparable(self):
        base = stored(1, pages=[A, B], issues={"orphan_relative_to_complete_crawl_candidate": [A]})
        target = stored(2, pages=[A, B], coverage_state=PARTIAL, issues={})
        result = compare_health(base, target)
        orphan = self.rows(result)["orphan_relative_to_complete_crawl_candidate"]
        self.assertEqual((orphan["state"], orphan["reason"]), ("not_comparable", "check_not_run_in_target"))
        self.assertNotIn("fixed", orphan)
        self.assertEqual(result["totals"]["fixed"], 0)
        both_partial = compare_health(stored(1, pages=[A], coverage_state=PARTIAL, issues={}),
                                      stored(2, pages=[A], coverage_state=PARTIAL, issues={}))
        self.assertEqual(both_partial["issue_types"], [])

    def test_truncated_url_lists_make_counts_inexact(self):
        urls = sorted(f"https://site.example.com/p{index}" for index in range(MAX_URLS_PER_ISSUE + 20))
        base = stored(1, pages=urls, issues={"raw_title_missing_candidate": urls})  # stores the first 100 sorted
        target = stored(2, pages=urls, issues={"raw_title_missing_candidate": urls[:10]})
        result = compare_health(base, target)
        row = self.rows(result)["raw_title_missing_candidate"]
        self.assertFalse(row["exact"])
        self.assertFalse(result["exact"])
        self.assertEqual((row["base_affected"], row["fixed"]), (MAX_URLS_PER_ISSUE + 20, MAX_URLS_PER_ISSUE - 10))
        self.assertEqual(len(row["fixed_urls"]), result["max_urls_per_list"])

    def test_urls_past_a_truncated_list_are_unknown_not_fixed(self):
        urls = sorted(f"https://site.example.com/p{index:03d}" for index in range(MAX_URLS_PER_ISSUE + 20))
        base = stored(1, pages=urls, issues={"raw_title_missing_candidate": urls[20:]})  # 100, not truncated
        target = stored(2, pages=urls, issues={"raw_title_missing_candidate": urls})    # stores urls[:100]
        row = self.rows(compare_health(base, target))["raw_title_missing_candidate"]
        self.assertEqual((row["fixed"], row["new"], row["persisting"]), (0, 20, 80))
        self.assertEqual(row["new_urls"], urls[:20])
        self.assertFalse(row["exact"])

    def test_rejects_cross_project_mixed_method_and_same_crawl(self):
        base = stored(1, pages=[A], issues={})
        with self.assertRaises(ValidationError):
            compare_health(base, stored(2, pages=[A], issues={}, project_id=2))
        with self.assertRaises(ValidationError):
            compare_health(base, stored(2, pages=[A], issues={}, method="site-health-v0"))
        with self.assertRaises(ValidationError):
            compare_health(base, stored(1, pages=[A], issues={}))

    def test_unscored_crawls_have_no_score_change(self):
        result = compare_health(stored(1, pages=[], issues={}), stored(2, pages=[A], issues={}))
        self.assertIsNone(result["score_change"])


class SiteHealthSuppressionOverlayTests(SimpleTestCase):
    def test_no_suppressions_reproduce_the_stored_score_even_past_a_truncated_list(self):
        urls = sorted(f"https://site.example.com/p{index:03d}" for index in range(MAX_URLS_PER_ISSUE + 20))
        snapshot = stored(1, pages=urls + [A], issues={"raw_title_missing_candidate": urls,
                                                       "raw_title_short_candidate": [A]})
        self.assertTrue(snapshot.issues[0]["urls_truncated"])
        effective = effective_health(snapshot)
        self.assertEqual((effective["score"], effective["areas"], effective["exact"]),
                         (snapshot.score, snapshot.areas, True))
        self.assertEqual(effective["stored_score"], snapshot.score)
        # Rows stored before `scored_urls` existed fall back to the prefix and say the result is inexact.
        for row in snapshot.issues:
            row.pop("scored_urls")
        legacy = effective_health(snapshot)
        self.assertFalse(legacy["exact"])
        self.assertNotEqual(legacy["score"], snapshot.score)

    def test_suppressions_match_compute_health_by_url_and_by_type(self):
        pages = [A, B, C]
        issues = {"observed_http_error_candidate": [A, B, D], "raw_title_short_candidate": [C]}
        snapshot = stored(1, pages=pages, issues=issues)
        for suppressed in ([("observed_http_error_candidate", A)], [("observed_http_error_candidate", None)],
                           [("raw_title_short_candidate", C), ("observed_http_error_candidate", B)]):
            expected = compute_health(pages=pages, issues=issues, coverage_state=COMPLETE, suppressed=suppressed)
            effective = effective_health(snapshot, suppressed)
            self.assertEqual((effective["score"], effective["areas"]), (expected["score"], expected["areas"]))
            self.assertEqual(effective["stored_score"], snapshot.score)
        rows = {row["issue_type"]: row for row in effective_health(
            snapshot, [("observed_http_error_candidate", A)])["issues"]}
        error = rows["observed_http_error_candidate"]
        self.assertEqual((error["suppressed_urls"], error["active_urls"], error["unscored_urls"]), (1, 2, 1))
        by_type = effective_health(snapshot, [("observed_http_error_candidate", None)])["issues"]
        self.assertEqual((by_type[-1]["issue_type"], by_type[-1]["type_suppressed"]),
                         ("observed_http_error_candidate", True))

    def test_compare_leaves_suppressed_urls_and_types_out(self):
        base = stored(1, pages=[A, B, C], issues={"observed_http_error_candidate": [A, B],
                                                  "raw_title_short_candidate": [C]})
        target = stored(2, pages=[A, B, C], issues={"observed_http_error_candidate": [B, C]})
        result = compare_health(base, target, [("observed_http_error_candidate", A),
                                               ("raw_title_short_candidate", None)])
        rows = {row["issue_type"]: row for row in result["issue_types"]}
        errors = rows["observed_http_error_candidate"]
        self.assertEqual((errors["fixed_urls"], errors["new_urls"], errors["persisting"], errors["suppressed_urls"]),
                         ([], [C], 1, 1))
        self.assertEqual(rows["raw_title_short_candidate"]["state"], "suppressed")
        self.assertEqual(result["totals"], {"new": 1, "fixed": 0, "not_reevaluated": 0, "persisting": 1})
        self.assertEqual(result["score_change"], result["target"]["score"] - result["base"]["score"])
        self.assertEqual(result["base"]["stored_score"], base.score)
        self.assertNotEqual(result["base"]["score"], base.score)

    def test_url_suppression_counts_past_a_truncated_list_are_marked_inexact(self):
        urls = sorted(f"https://site.example.com/p{index:03d}" for index in range(MAX_URLS_PER_ISSUE + 20))
        # Stored row keeps urls[:100]; scored_urls keeps the 105 evaluated pages.
        snapshot = stored(1, pages=urls[:105], issues={"raw_title_missing_candidate": urls})
        row = snapshot.issues[0]
        self.assertTrue(row["urls_truncated"])

        def overlay(url):
            return effective_health(snapshot, [("raw_title_missing_candidate", url)])["issues"][0]

        listed = overlay(urls[50])
        self.assertEqual((listed["suppressed_urls"], listed["active_urls"], listed["suppression_counts_exact"]),
                         (1, MAX_URLS_PER_ISSUE + 19, True))
        scored_only = overlay(urls[102])  # past the stored prefix, but known from scored_urls
        self.assertEqual((scored_only["suppressed_urls"], scored_only["suppression_counts_exact"]), (1, True))
        unknown = overlay(urls[115])  # past both: may or may not be affected
        self.assertEqual((unknown["suppressed_urls"], unknown["suppression_counts_exact"]), (0, False))
        before_cutoff = overlay("https://site.example.com/a")  # sorts before the last stored URL: known absent
        self.assertEqual((before_cutoff["suppressed_urls"], before_cutoff["suppression_counts_exact"]), (0, True))


BLOG, BLOG_POST, BLOGGER, SHOP = (f"https://site.example.com{path}"
                                  for path in ("/blog", "/blog/post", "/blogger", "/shop"))


class SiteHealthSegmentTests(SimpleTestCase):
    def test_prefixes_are_normalized_and_validated(self):
        self.assertEqual(normalize_path_prefix(" /blog/ "), "/blog")
        self.assertEqual(normalize_path_prefix("/blog/çiçek"), "/blog/%C3%A7i%C3%A7ek")
        self.assertEqual(normalize_path_prefix("/a%20b"), "/a%20b")
        # Crawled URLs carry the crawler's escapes (`crawling.CrawlScope.validate_url`, same quote safe set).
        from urllib.parse import quote
        crawled = "https://site.example.com" + quote("/blog/çiçek/yazı", safe="/%:@-._~!$&'()*+,;=")
        self.assertTrue(segment_matcher(normalize_path_prefix("/blog/çiçek"))(crawled))
        for bad in ("/", "//", "blog", "", "/blog?x=1", "/blog#top", "/a b", "//cdn.example.com/x", "/a\\b",
                    "/" + "a" * 200, None, 7):
            with self.assertRaises(ValidationError, msg=bad):
                normalize_path_prefix(bad)

    def test_matching_stays_on_a_path_boundary(self):
        match = segment_matcher("/blog")
        self.assertEqual([match(url) for url in (BLOG, BLOG + "/", BLOG_POST, BLOGGER, SHOP, BLOG + "?page=2",
                                                 "https://other.site.example.com/blog/x", "not a url")],
                         [True, True, True, False, False, True, True, False])
        self.assertTrue(segment_matcher(None)("anything"))

    def test_segment_scores_only_its_pages_and_issues(self):
        pages = [BLOG, BLOG_POST, BLOGGER, SHOP]
        issues = {"observed_http_error_candidate": [BLOGGER, SHOP], "raw_title_short_candidate": [BLOG_POST]}
        snapshot = stored(1, pages=pages, issues=issues)
        whole = effective_health(snapshot)
        self.assertNotIn("segment_counts_exact", whole)
        self.assertNotIn("affected_exact", whole["issues"][0])
        blog = effective_health(snapshot, segment="/blog")
        expected = compute_health(pages=[BLOG, BLOG_POST], coverage_state=COMPLETE,
                                  issues={"raw_title_short_candidate": [BLOG_POST]})
        self.assertEqual((blog["score"], blog["areas"], blog["pages_evaluated"]),
                         (expected["score"], expected["areas"], 2))
        self.assertEqual([row["issue_type"] for row in blog["issues"]], ["raw_title_short_candidate"])
        self.assertEqual((blog["issues"][0]["urls"], blog["issues"][0]["affected_exact"], blog["segment_counts_exact"]),
                         ([BLOG_POST], True, True))
        empty = effective_health(snapshot, segment="/nothing")
        self.assertEqual((empty["score"], empty["band"], empty["issues"], empty["pages_evaluated"]),
                         (None, "not_scored", [], 0))
        self.assertTrue(all(area["state"] == "not_evaluated" for area in empty["areas"].values()))
        summary = snapshot_summary(snapshot, segment="/blog")
        self.assertEqual((summary["pages_evaluated"], summary["stored_score"]), (2, expected["score"]))
        self.assertEqual(snapshot_summary(snapshot)["pages_evaluated"], 4)

    def test_segment_and_suppression_combine(self):
        snapshot = stored(1, pages=[BLOG, BLOG_POST, SHOP], issues={"observed_http_error_candidate": [BLOG, SHOP],
                                                                    "raw_title_short_candidate": [BLOG_POST]})
        suppressed = [("observed_http_error_candidate", BLOG), ("observed_http_error_candidate", SHOP)]
        result = effective_health(snapshot, suppressed, "/blog")
        expected = compute_health(pages=[BLOG, BLOG_POST], coverage_state=COMPLETE, suppressed=suppressed,
                                  issues={"observed_http_error_candidate": [BLOG],
                                          "raw_title_short_candidate": [BLOG_POST]})
        self.assertEqual(result["score"], expected["score"])
        error = next(row for row in result["issues"] if row["issue_type"] == "observed_http_error_candidate")
        # Only the in-segment suppression is counted; the /shop one belongs to another segment.
        self.assertEqual((error["affected_urls"], error["suppressed_urls"], error["active_urls"]), (1, 1, 0))
        summary = snapshot_summary(snapshot, suppressed, "/blog")
        self.assertEqual((summary["score"], summary["stored_score"]),
                         (expected["score"], effective_health(snapshot, segment="/blog")["score"]))

    def test_truncated_row_without_a_listed_url_in_the_segment(self):
        listed = sorted(f"https://site.example.com/a{index:03d}" for index in range(MAX_URLS_PER_ISSUE))
        late = ["https://site.example.com/zone/x", "https://site.example.com/zone/y"]
        # The stored row keeps the 100 /a… URLs; /zone/x is an evaluated page (in scored_urls), /zone/y is not.
        snapshot = stored(1, pages=listed + late[:1], issues={"raw_title_missing_candidate": listed + late})
        self.assertTrue(snapshot.issues[0]["urls_truncated"])
        result = effective_health(snapshot, [("raw_title_missing_candidate", late[1])], "/zone")
        row = result["issues"][0]
        self.assertEqual((row["urls"], row["scored_urls"], row["affected_urls"], row["affected_exact"]),
                         ([], [late[0]], 1, False))
        self.assertEqual((row["suppressed_urls"], row["suppression_counts_exact"]), (0, False))
        self.assertEqual((result["score"], result["segment_counts_exact"]), (0, False))
        target = stored(2, pages=listed + late[:1], issues={"raw_title_missing_candidate": late})
        compared = compare_health(snapshot, target, (), "/zone")
        zone = {item["issue_type"]: item for item in compared["issue_types"]}["raw_title_missing_candidate"]
        # /zone/x is past the base's cut-off: unknown there, so it is neither new nor persisting.
        self.assertEqual((zone["new"], zone["fixed"], zone["persisting"], zone["exact"]), (0, 0, 0, False))
        self.assertEqual((zone["base_affected"], zone["target_affected"]), (1, 2))
        detail = snapshot_detail(target, [snapshot, target], segment="/zone")
        self.assertEqual(detail["issues"][0]["history"], [1, 2])
        self.assertEqual(detail["issues"][0]["change"]["exact"], False)
        self.assertTrue(detail["segment_counts_exact"])  # the target row itself is not truncated
        self.assertFalse(compared["exact"])

    def test_compare_and_detail_inside_a_segment(self):
        base = stored(1, pages=[BLOG, BLOG_POST, SHOP], issues={"observed_http_error_candidate": [BLOG, SHOP]})
        target = stored(2, pages=[BLOG, BLOG_POST, SHOP], issues={"observed_http_error_candidate": [BLOG_POST, SHOP]})
        result = compare_health(base, target, (), "/blog")
        row = result["issue_types"][0]
        self.assertEqual((row["new_urls"], row["fixed_urls"], row["persisting"]), ([BLOG_POST], [BLOG], 0))
        self.assertEqual((row["base_affected"], row["target_affected"]), (1, 1))
        self.assertEqual(result["base"]["pages_evaluated"], 2)
        shop = compare_health(base, target, (), "/shop")
        self.assertEqual((shop["issue_types"][0]["persisting"], shop["totals"]["new"]), (1, 0))
        detail = snapshot_detail(target, [base, target], segment="/blog")
        rows = {item["issue_type"]: item for item in detail["issues"]}
        self.assertEqual(rows["observed_http_error_candidate"]["change"]["new"], 1)
        self.assertEqual(rows["observed_http_error_candidate"]["history"], [1, 1])
        whole = snapshot_detail(target, [base, target])
        self.assertNotIn("segment_counts_exact", whole)
        self.assertEqual(whole["issues"][0]["history"], [2, 2])


class SiteHealthDetailTests(SimpleTestCase):
    def test_rows_carry_history_and_change_and_fixed_types_are_listed(self):
        base = stored(1, pages=[A, B, C], issues={"observed_http_error_candidate": [A, B],
                                                  "raw_title_short_candidate": [C]})
        target = stored(2, pages=[A, B, C], issues={"observed_http_error_candidate": [B],
                                                    "raw_title_missing_candidate": [A]})
        detail = snapshot_detail(target, [base, target])
        rows = {row["issue_type"]: row for row in detail["issues"]}
        errors, missing = rows["observed_http_error_candidate"], rows["raw_title_missing_candidate"]
        self.assertEqual(errors["history"], [2, 1])
        self.assertEqual(errors["change"], {"new": 0, "fixed": 1, "not_reevaluated": 0, "persisting": 1, "exact": True})
        self.assertEqual((missing["history"], missing["change"]["new"]), ([0, 1], 1))
        self.assertTrue(all("scored_urls" not in row for row in detail["issues"]))
        self.assertNotIn("evaluated_urls", detail["coverage"])
        self.assertEqual([(row["issue_type"], row["fixed_urls"], row["history"]) for row in detail["fixed_issue_types"]],
                         [("raw_title_short_candidate", [C], [1, 0])])
        self.assertEqual([item["score"] for item in detail["score_history"]], [base.score, target.score])
        self.assertEqual((detail["snapshot"]["crawl_run_id"], detail["previous"]["crawl_run_id"]), (2, 1))

    def test_first_snapshot_has_no_change_and_suppressed_types_have_none(self):
        base = stored(1, pages=[A, B], issues={"observed_http_error_candidate": [A]})
        first = snapshot_detail(base, [base])
        self.assertIsNone(first["previous"])
        self.assertEqual((first["issues"][0]["change"], first["issues"][0]["history"], first["fixed_issue_types"]),
                         (None, [1], []))
        target = stored(2, pages=[A, B], issues={"observed_http_error_candidate": [A, B]})
        suppressed = snapshot_detail(target, [base, target], [("observed_http_error_candidate", None)])
        row = suppressed["issues"][0]
        self.assertEqual((row["type_suppressed"], row["change"], row["history"]), (True, None, [0, 0]))
        self.assertEqual(suppressed["snapshot"]["score"], 100)

    def test_checks_that_did_not_run_read_none_not_zero(self):
        base = stored(1, pages=[A, B], coverage_state=PARTIAL, issues={})
        target = stored(2, pages=[A, B], issues={"orphan_relative_to_complete_crawl_candidate": [A]})
        row = snapshot_detail(target, [base, target])["issues"][0]
        self.assertEqual((row["issue_type"], row["history"], row["change"]),
                         ("orphan_relative_to_complete_crawl_candidate", [None, 1], None))
        # Fixed or not, a check missing from the target crawl is never listed as fixed.
        back = stored(3, pages=[A, B], coverage_state=PARTIAL, issues={})
        self.assertEqual(snapshot_detail(back, [target, back])["fixed_issue_types"], [])

    def test_history_must_end_with_the_snapshot_inside_one_project(self):
        base, target = stored(1, pages=[A], issues={}), stored(2, pages=[A], issues={})
        for history in ([], [target, base], [stored(3, pages=[A], issues={}, project_id=2), target],
                        [stored(index, pages=[A], issues={}) for index in range(10, 20)] + [target]):
            with self.assertRaises(ValidationError):
                snapshot_detail(target, history)


JS, HEAVY, NO_LD, STALE = ai_readiness.PAGE_ISSUE_TYPES
LLMS = ai_readiness.LLMS_TXT
LLMS_URL = "https://site.example.com/llms.txt"


def fetched(body=b"", *, status=200, url=LLMS_URL, content_type="text/plain"):
    from .crawling import FetchResponse
    return llms_txt.classify(origin="https://site.example.com", url=LLMS_URL, response=FetchResponse(
        url=url, status=status, headers={"content-type": content_type} if content_type else {}, body=body))


class LlmsTxtTests(SimpleTestCase):
    def test_classification_of_fetched_responses(self):
        cases = [
            (fetched("﻿\n# Example site\n\n> Summary\n".encode()), "present", ""),
            (fetched(b"# Docs", content_type="text/markdown; charset=utf-8"), "present", ""),
            (fetched(b"# Docs", url="https://www.site.example.com/llms.txt"), "present", ""),  # host redirect
            (fetched(status=404), "missing", ""), (fetched(status=410), "missing", ""),
            (fetched(status=403), "denied", "http_403"), (fetched(status=500), "failed", "http_500"),
            (fetched(b"# Docs", url="https://site.example.com/"), "not_llms_txt", "redirected"),
            (fetched(b"<!doctype html><h1>Home</h1>", content_type=""), "not_llms_txt", "html"),
            (fetched(b"# Docs", content_type="text/html"), "not_llms_txt", "html"),
            (fetched(b" \n\t"), "not_llms_txt", "empty"),
            (fetched(b"Example site\n# Later"), "not_llms_txt", "no_title"),
            (fetched(b"#Example"), "not_llms_txt", "no_title"), (fetched(b"## Example"), "not_llms_txt", "no_title"),
            (fetched(b"#   "), "not_llms_txt", "no_title"),
        ]
        for value, state, reason in cases:
            with self.subTest(value=value):
                self.assertEqual((value["state"], value["reason"]), (state, reason))
                self.assertTrue(llms_txt.valid(value))
        stored = fetched(b"# Docs")
        self.assertEqual((stored["status_code"], stored["bytes"], stored["content_type"]), (200, 6, "text/plain"))
        self.assertNotIn("# Docs", json.dumps(stored))  # the body is never stored
        for broken in (None, [], {**stored, "extra": 1}, {**stored, "method": "llms-txt-v0"}, {**stored, "state": "ok"},
                       {**stored, "url": "https://site.example.com/robots.txt"}, {**stored, "bytes": "6"}):
            self.assertFalse(llms_txt.valid(broken))

    def test_site_level_inputs_run_only_on_a_conclusive_in_scope_result(self):
        project = SimpleNamespace(canonical_origin="https://site.example.com")
        with patch.object(ai_readiness, "in_scope_page_url", lambda _project, url: url.startswith(LLMS_URL)):
            self.assertEqual(ai_readiness.site_level_inputs(project, {"llms_txt": fetched(status=404)}),
                             ({LLMS: {LLMS_URL}}, [LLMS_URL], []))
            self.assertEqual(ai_readiness.site_level_inputs(project, {"llms_txt": fetched(b"<html>")}),
                             ({LLMS: {LLMS_URL}}, [LLMS_URL], []))
            self.assertEqual(ai_readiness.site_level_inputs(project, {"llms_txt": fetched(b"# Docs")}),
                             ({}, [LLMS_URL], []))
            failed = llms_txt.result(origin="https://site.example.com", url=LLMS_URL, state="failed", reason="dns_error")
            foreign = {**fetched(status=404), "url": "https://other.example/llms.txt"}
            for discovery in ({}, None, {"llms_txt": failed}, {"llms_txt": fetched(status=503)},
                              {"llms_txt": {"state": "missing"}}, {"llms_txt": foreign},
                              {"llms_txt": llms_txt.result(origin="o", url=LLMS_URL, state="robots_disallowed")}):
                self.assertEqual(ai_readiness.site_level_inputs(project, discovery), ({}, [], [LLMS]))

    def test_site_level_notice_is_listed_unscored_and_never_evaluates_an_area(self):
        page_checks = [*ai_readiness.PAGE_ISSUE_TYPES]
        only = compute_health(pages=[A], coverage_state=COMPLETE, issues={LLMS: [LLMS_URL]}, not_run=page_checks)
        self.assertEqual((only["score"], only["areas"]["ai_readiness"]["state"]), (100, "not_evaluated"))
        self.assertIn(LLMS, only["checks_run"])
        row = only["issues"][0]
        self.assertEqual((row["issue_type"], row["urls"], row["unscored_urls"], row["scored_urls"]),
                         (LLMS, [LLMS_URL], 1, []))
        mixed = compute_health(pages=[A, B], coverage_state=COMPLETE, issues={LLMS: [LLMS_URL], HEAVY: [A]})
        self.assertEqual((mixed["score"], mixed["areas"]["ai_readiness"]["score"]), (75, 75))
        self.assertEqual(effective_health(stored(1, pages=[A], issues={LLMS: [LLMS_URL]}), segment="/blog")["issues"], [])

    def test_compare_reads_an_added_llms_txt_as_fixed_only_when_the_target_checked_it(self):
        def snap(pk, issues, *, checked, not_run=()):
            snapshot = stored(pk, pages=[A], issues=issues, not_run=not_run)
            snapshot.coverage["site_urls"] = checked
            return snapshot

        missing = snap(1, {LLMS: [LLMS_URL]}, checked=[LLMS_URL])
        added = snap(2, {}, checked=[LLMS_URL])
        row = {row["issue_type"]: row for row in compare_health(missing, added)["issue_types"]}[LLMS]
        self.assertEqual((row["fixed"], row["fixed_urls"], row["not_reevaluated"]), (1, [LLMS_URL], 0))
        moved = snap(3, {}, checked=["https://site.example.com/elsewhere/llms.txt"])  # another URL was checked
        row = {row["issue_type"]: row for row in compare_health(missing, moved)["issue_types"]}[LLMS]
        self.assertEqual((row["fixed"], row["not_reevaluated_urls"]), (0, [LLMS_URL]))
        unknown = snap(4, {}, checked=[], not_run=[LLMS])  # the fetch failed: not comparable, never fixed
        row = {row["issue_type"]: row for row in compare_health(missing, unknown)["issue_types"]}[LLMS]
        self.assertEqual((row["state"], row["reason"]), ("not_comparable", "check_not_run_in_target"))
        detail = snapshot_detail(added, [missing, added])
        self.assertEqual([(row["issue_type"], row["fixed_urls"]) for row in detail["fixed_issue_types"]],
                         [(LLMS, [LLMS_URL])])
        self.assertNotIn("site_urls", detail["coverage"])
        new = {row["issue_type"]: row for row in compare_health(added, missing)["issue_types"]}[LLMS]
        self.assertEqual((new["new"], new["new_on_unevaluated_base_urls"]), (1, 0))


class SiteHealthAIReadinessTests(SimpleTestCase):
    def test_ai_warnings_lower_the_area_and_checks_without_evidence_do_not_run(self):
        result = compute_health(pages=[A, B], coverage_state=COMPLETE, not_run=[JS],
                                issues={HEAVY: [A], NO_LD: [B], JS: [B]})
        self.assertEqual(result["areas"]["ai_readiness"], {"state": "evaluated", "score": 75, "band": "good"})
        self.assertEqual(result["score"], 75)
        self.assertEqual((JS in result["checks_not_run"], JS in result["checks_run"]), (True, False))
        self.assertNotIn(JS, {row["issue_type"] for row in result["issues"]})  # no evidence: never listed
        notices = compute_health(pages=[A], coverage_state=COMPLETE, issues={NO_LD: [A], STALE: [A]})
        self.assertEqual((notices["score"], notices["areas"]["ai_readiness"]["score"]), (100, 100))
        nothing = compute_health(pages=[A], coverage_state=COMPLETE, issues={}, not_run=ai_readiness.ISSUE_TYPES)
        self.assertEqual(nothing["areas"]["ai_readiness"]["state"], "not_evaluated")
        with self.assertRaises(ValidationError):
            compute_health(pages=[A], coverage_state=COMPLETE, issues={}, not_run=["made_up_candidate"])

    def test_snapshots_stored_before_the_ai_checks_read_them_as_not_run(self):
        legacy = stored(1, pages=[A, B], issues={"raw_title_short_candidate": [A]}, legacy=True)
        self.assertEqual(checks_not_run(legacy.coverage), sorted(ai_readiness.ISSUE_TYPES))
        effective = effective_health(legacy)
        self.assertEqual((effective["areas"]["ai_readiness"]["state"], effective["score"]),
                         ("not_evaluated", legacy.score))
        current = stored(2, pages=[A, B], issues={"raw_title_short_candidate": [A], HEAVY: [B]}, not_run=[JS])
        self.assertEqual(checks_not_run(current.coverage), [JS])
        self.assertEqual(effective_health(current)["areas"]["ai_readiness"]["score"], 75)  # (1 + 0.5) / 2
        detail = snapshot_detail(current, [legacy, current])
        heavy = next(row for row in detail["issues"] if row["issue_type"] == HEAVY)
        self.assertEqual((heavy["history"], heavy["change"]), ([None, 1], None))  # not 0 → 1 "new"
        self.assertEqual(detail["coverage"]["checks_not_run"], [JS])
        self.assertNotIn("checks_run", detail["coverage"])
        self.assertEqual(snapshot_detail(legacy, [legacy])["coverage"]["checks_not_run"],
                         sorted(ai_readiness.ISSUE_TYPES))
        compared = {row["issue_type"]: row for row in compare_health(legacy, current)["issue_types"]}
        self.assertEqual((compared[HEAVY]["state"], compared[HEAVY]["reason"]),
                         ("not_comparable", "check_not_run_in_base"))
        self.assertNotIn(JS, compared)  # run in neither crawl
        back = compare_health(current, legacy)
        self.assertEqual({row["issue_type"]: row["reason"] for row in back["issue_types"]}[HEAVY],
                         "check_not_run_in_target")
        self.assertEqual(snapshot_detail(legacy, [current, legacy])["fixed_issue_types"], [])

    def test_last_modified_header_parsing(self):
        parse = ai_readiness._last_modified
        self.assertEqual(parse("Wed, 21 Oct 2015 07:28:00 GMT").isoformat(), "2015-10-21T07:28:00+00:00")
        self.assertEqual(parse("Wed, 21 Oct 2015 07:28:00 -0000").isoformat(), "2015-10-21T07:28:00+00:00")
        for value in ("", "yesterday", "Wed, 99 Foo 2015", None):
            self.assertIsNone(parse(value))


def custom(pk, conditions, name="Custom", severity="warning"):
    return SiteHealthCustomIssue(pk=pk, project_id=1, name=name, severity=severity, conditions=conditions)


def facts(url, **fields):
    page = CrawlPageSnapshot(requested_url=url, final_url=fields.pop("final_url", ""),
                             status_code=fields.pop("status_code", 200), **fields)
    return page_facts(page)


class SiteHealthCustomIssueTests(SimpleTestCase):
    def test_conditions_use_a_strict_allowlist(self):
        self.assertEqual(normalize_conditions([{"field": "title", "operator": "is_empty"},
                                               {"field": "status_code", "operator": "gte", "value": 400}]),
                         [{"field": "title", "operator": "is_empty", "value": None},
                          {"field": "status_code", "operator": "gte", "value": 400}])
        for bad in ([], [{"field": "title", "operator": "contains", "value": "x"}] * 11, {"field": "title"},
                    [{"field": "title", "operator": "regex", "value": "x"}],
                    [{"field": "body", "operator": "contains", "value": "x"}],
                    [{"field": "status_code", "operator": "contains", "value": "4"}],
                    [{"field": "title", "operator": "gt", "value": 3}],
                    [{"field": "status_code", "operator": "eq", "value": True}],
                    [{"field": "status_code", "operator": "eq", "value": 4.0}],
                    [{"field": "status_code", "operator": "eq", "value": -1}],
                    [{"field": "status_code", "operator": "eq", "value": 1_000_001}],
                    [{"field": "title", "operator": "contains", "value": " "}],
                    [{"field": "title", "operator": "contains", "value": "x" * 201}],
                    [{"field": "title", "operator": "is_empty", "value": "x"}],
                    [{"field": "title", "operator": "contains"}],
                    [{"field": "title", "operator": "contains", "value": "x", "extra": 1}], ["title"]):
            with self.assertRaises(ValidationError, msg=bad):
                normalize_conditions(bad)

    def test_page_facts_and_every_operator(self):
        page = facts(A, final_url=B, title="Spring Sale", meta_description="", canonical_url=A,
                     robots_directives=[{"agent": "robots", "content": "NOINDEX, follow"}, "junk"],
                     headings=[{"level": "h1", "text": "x"}, {"level": "h1", "text": "y"}, {"level": "h2"}, 3],
                     links=[{"url": A, "internal": True}, {"url": "https://other.example/", "internal": False}, None],
                     structured_data="not a list", redirect_chain=[{"url": A}], hreflang=[{}, {}])
        self.assertEqual((page["url"], page["h1_count"], page["internal_link_count"], page["external_link_count"]),
                         (B, 2, 1, 1))
        self.assertEqual((page["structured_data_count"], page["redirect_count"], page["hreflang_count"],
                          page["meta_robots"], page["title_length"]), (0, 1, 2, "NOINDEX, follow", 11))

        def holds(field, operator, value=None):
            return matches(normalize_conditions([{"field": field, "operator": operator, "value": value}]), page)

        self.assertTrue(holds("title", "contains", "sale"))  # case-insensitive
        self.assertFalse(holds("title", "not_contains", "SALE"))
        self.assertTrue(holds("title", "equals", "spring sale"))
        self.assertTrue(holds("meta_description", "is_empty"))
        self.assertFalse(holds("meta_description", "not_empty"))
        self.assertTrue(holds("meta_robots", "contains", "noindex"))
        self.assertTrue(holds("url", "contains", "/b"))
        for operator, value, expected in (("eq", 2, True), ("ne", 2, False), ("gt", 1, True), ("gte", 3, False),
                                          ("lt", 3, True), ("lte", 1, False)):
            self.assertEqual(holds("h1_count", operator, value), expected, operator)
        # Every condition must hold, and a missing status never matches a number filter.
        both = normalize_conditions([{"field": "title", "operator": "contains", "value": "sale"},
                                     {"field": "status_code", "operator": "gte", "value": 400}])
        self.assertFalse(matches(both, page))
        self.assertFalse(matches(normalize_conditions([{"field": "status_code", "operator": "lte", "value": 600}]),
                                 {**page, "status_code": None}))

    def test_rows_list_history_and_change_without_a_score(self):
        missing = [{"field": "title", "operator": "is_empty"}]
        base = stored(1, pages=[A, B, C], issues={})
        target = stored(2, pages=[A, B, D], issues={})
        page_facts_by_crawl = {1: {A: facts(A, title=""), B: facts(B, title="B"), C: facts(C, title="")},
                               2: {A: facts(A, title="A"), B: facts(B, title=""), D: facts(D, title="")}}
        rows = custom_issue_rows([custom(7, missing)], [base, target], page_facts_by_crawl)
        row = rows[0]
        self.assertEqual((row["custom_issue_id"], row["scored"], row["state"], row["affected_urls"], row["urls"]),
                         (7, False, "evaluated", 2, [B, D]))
        self.assertEqual(row["history"], [2, 2])
        # A fixed only when the target evaluated it; C was not re-evaluated.
        self.assertEqual(row["change"], {"new": 2, "fixed": 1, "not_reevaluated": 1, "persisting": 0, "exact": True})
        first = custom_issue_rows([custom(7, missing)], [base], page_facts_by_crawl)[0]
        self.assertEqual((first["change"], first["history"]), (None, [2]))
        # Custom issues never enter the score, the catalog or suppressions.
        self.assertEqual(snapshot_summary(target)["score"], target.score)
        self.assertNotIn("7", CRAWL_ISSUES)

    def test_segment_empty_crawl_and_invalid_stored_definition(self):
        missing = [{"field": "title", "operator": "is_empty"}]
        snapshot = stored(1, pages=[BLOG, BLOG_POST, SHOP], issues={})
        crawl = {1: {BLOG: facts(BLOG), BLOG_POST: facts(BLOG_POST), SHOP: facts(SHOP)}}
        row = custom_issue_rows([custom(1, missing)], [snapshot], crawl, "/blog")[0]
        self.assertEqual((row["urls"], row["affected_urls"], row["history"]), ([BLOG, BLOG_POST], 2, [2]))
        empty = custom_issue_rows([custom(1, missing)], [snapshot], crawl, "/none")[0]
        self.assertEqual((empty["state"], empty["affected_urls"], empty["history"]), ("no_evaluated_pages", None, [None]))
        broken = custom_issue_rows([custom(2, [{"field": "title", "operator": "regex", "value": ".*"}])],
                                   [snapshot], crawl)[0]
        self.assertEqual((broken["state"], broken["affected_urls"], broken["conditions"]), ("invalid", None, None))


class SiteHealthCatalogTests(SimpleTestCase):
    def test_every_recorder_detector_is_catalogued(self):
        emitted = {"canonical_" + rule for rule in findings._CANONICAL_RULES}
        emitted |= {f"schema_{state}_candidate" for state in ("invalid_syntax", "type_shape_issue_observed")}
        emitted |= {f"raw_{field}_{rule}_candidate" for field in ("title", "meta_description")
                    for rule in ("missing", "short", "excessive")}
        emitted |= {"orphan_relative_to_complete_crawl_candidate", "weakly_connected_candidate",
                    "pagination_variant_candidate", "high_variant_count_candidate", "observed_http_error_candidate",
                    "observed_redirect_chain_candidate", "observed_internal_link_http_error_candidate",
                    "conflicting_raw_hreflang_candidate", "exact_raw_html_duplicate_candidate",
                    "duplicate_raw_title_candidate", "duplicate_raw_description_candidate"}
        # C02.2a AI-readiness checks are catalogued and scored, but never emitted by the Finding recorder.
        self.assertFalse(emitted & set(ai_readiness.ISSUE_TYPES))
        self.assertEqual(emitted | set(ai_readiness.ISSUE_TYPES), set(CRAWL_ISSUES))
        self.assertEqual({CRAWL_ISSUES[name]["area"] for name in ai_readiness.ISSUE_TYPES}, {"ai_readiness"})
        listed = set(findings._LOCAL_SIGNALS) | set(findings._ENGINE_SIGNALS)
        listed |= {f"poor_crux_field_{metric}_candidate" for metric in ("lcp", "inp", "cls")}
        listed |= {"low_lighthouse_lab_score_candidate", "crux_field_threshold_regression_candidate"}
        self.assertEqual(listed, set(LISTED_ISSUES))
        self.assertFalse(set(CRAWL_ISSUES) & set(LISTED_ISSUES))

    def test_every_finding_source_has_an_area_or_is_excluded(self):
        sources = {field.name for field in Finding._meta.concrete_fields if field.name.startswith("source_")}
        crawl_bound = {"source_diagnostics", "source_indexation", "source_performance"}
        self.assertEqual(sources, crawl_bound | set(SOURCE_FAMILY_AREAS) | set(EXCLUDED_SOURCES))

    def test_catalog_uses_known_areas_and_severities_and_is_published(self):
        for entry in [*CRAWL_ISSUES.values(), *LISTED_ISSUES.values()]:
            self.assertIn(entry["area"], AREAS)
            self.assertIn(entry["severity"], {"error", "warning", "notice"})
        self.assertTrue(set(SOURCE_FAMILY_AREAS.values()) <= set(AREAS))
        published = methodology()
        self.assertEqual(published["method_version"], METHOD_VERSION)
        self.assertEqual(len(published["catalog"]), len(CRAWL_ISSUES) + len(LISTED_ISSUES))
        self.assertEqual(published["weights"]["notice"], 0)


@override_settings(STORAGES=TEST_STORAGES,
                   ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json", "text/csv", "text/html", "text/plain"}))
class SiteHealthSnapshotTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = get_user_model().objects.create_user("health@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Health org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Health project",
                                      canonical_origin="https://health.example.com")
        self.run = self.crawl(self.project, "https://health.example.com")

    def crawl(self, project, origin, actor=None):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        job.status = JobStatus.RUNNING
        job.save(update_fields=["status"])
        return CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                       pages_attempted=0, pages_observed=0, discovery={})

    def page(self, path, html, **fields):
        url = f"https://health.example.com{path}"
        content_hash = hashlib.sha256(html).hexdigest()
        with project_artifact_barrier(self.organization.pk, shared=True):
            key = save_private_artifact(scope=f"{project_artifact_scope(self.project)}/jobs/{self.run.job_id}",
                                        content=html, content_type="text/html", key_stem=content_hash[:32])
        artifact = Artifact.objects.create(job=self.run.job, project=self.project, key=key,
                                           content_type="text/html", size_bytes=len(html))
        return CrawlPageSnapshot.objects.create(crawl_run=self.run, project=self.project, requested_url=url,
            final_url=url, status_code=fields.pop("status_code", 200), content_hash=content_hash,
            raw_artifact=artifact, **fields)

    def finish(self, *, status=JobStatus.SUCCEEDED, discovery=None):
        count = self.run.pages.count()
        self.run.pages_attempted = self.run.pages_observed = count
        self.run.discovery = discovery or {}
        self.run.completed_at = timezone.now()
        self.run.save(update_fields=["pages_attempted", "pages_observed", "discovery", "completed_at"])
        self.run.job.status = status
        self.run.job.save(update_fields=["status"])

    def test_snapshot_stores_score_coverage_and_issues_and_is_idempotent(self):
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/untitled", b"<html>untitled</html>", meta_description="d" * 80)
        self.page("/broken", b"broken", status_code=500, **good)
        CrawlPageSnapshot.objects.create(crawl_run=self.run, project=self.project,
            requested_url="https://health.example.com/failed", error_category="timeout")
        self.finish()
        snapshot = build_site_health_snapshot(self.run.pk)
        self.assertEqual(snapshot.method_version, METHOD_VERSION)
        self.assertEqual(snapshot.coverage["pages_evaluated"], 3)
        self.assertEqual(snapshot.coverage["pages_observed"], 4)
        self.assertEqual(snapshot.coverage["state"], "partial")  # page failure keeps coverage partial
        self.assertIn("page_failures", snapshot.coverage["reasons"])
        self.assertIn("exact_raw_html_duplicate_candidate", snapshot.coverage["checks_not_run"])
        types = {row["issue_type"]: row for row in snapshot.issues}
        self.assertEqual(types["raw_title_missing_candidate"]["urls"], ["https://health.example.com/untitled"])
        self.assertEqual(types["observed_http_error_candidate"]["urls"], ["https://health.example.com/broken"])
        pages, issues, not_run, _site_urls = _crawl_inputs(self.project, snapshot.diagnostics)
        expected = compute_health(pages=pages, issues=issues, coverage_state="partial", not_run=not_run)
        self.assertEqual((snapshot.score, snapshot.band), (expected["score"], expected["band"]))
        self.assertLessEqual(snapshot.score, round(100 / 3))  # two of three evaluated pages have errors
        self.assertEqual(snapshot.areas["https_tls"]["state"], "not_evaluated")
        self.assertEqual(build_site_health_snapshot(self.run.pk).pk, snapshot.pk)
        self.assertEqual(SiteHealthSnapshot.objects.filter(crawl_run=self.run).count(), 1)
        with self.assertRaises(ValidationError):
            snapshot.save()

    def test_redirect_and_diagnostics_issues_score_against_the_evaluated_url(self):
        origin = "https://health.example.com"
        self.page("/", b"<html>home</html>", title="A descriptive page title", meta_description="d" * 80,
                  canonical_url=origin + "/broken")
        self.page("/broken", b"broken", status_code=500)
        CrawlPageSnapshot.objects.create(crawl_run=self.run, project=self.project, requested_url=origin + "/old",
            final_url=origin + "/new", status_code=200,
            redirect_chain=[{"url": origin + "/old", "status_code": 301}, {"url": origin + "/mid", "status_code": 301}])
        self.finish()
        snapshot = build_site_health_snapshot(self.run.pk)
        self.assertEqual(snapshot.coverage["evaluated_urls"], [origin + "/", origin + "/broken", origin + "/new"])
        rows = {row["issue_type"]: row for row in snapshot.issues}
        redirect = rows["observed_redirect_chain_candidate"]
        canonical = rows["canonical_canonical_target_non_200"]
        self.assertEqual((redirect["urls"], redirect["unscored_urls"]), ([origin + "/new"], 0))
        self.assertEqual((canonical["urls"], canonical["unscored_urls"]), ([origin + "/"], 0))
        pages, issues, not_run, _site_urls = _crawl_inputs(self.project, snapshot.diagnostics)
        self.assertEqual(snapshot.score, compute_health(pages=pages, issues=issues, not_run=not_run,
                                                        coverage_state=snapshot.coverage["state"])["score"])
        without = compute_health(pages=pages, coverage_state=snapshot.coverage["state"], not_run=not_run, issues={
            name: urls for name, urls in issues.items()
            if name not in {"observed_redirect_chain_candidate", "canonical_canonical_target_non_200"}})
        self.assertLess(snapshot.score, without["score"])
        self.assertLess(snapshot.areas["crawlability"]["score"], without["areas"]["crawlability"]["score"])

    def render(self, page, text, completeness="complete_for_supplied_html"):
        html = f"<!doctype html><html><body>{text}</body></html>".encode()  # never the raw page's bytes
        content_hash = hashlib.sha256(html).hexdigest()
        with project_artifact_barrier(self.organization.pk, shared=True):
            key = save_private_artifact(scope=f"{project_artifact_scope(self.project)}/jobs/{self.run.job_id}",
                                        content=html, content_type="text/html", key_stem=content_hash[:32])
        artifact = Artifact.objects.create(job=self.run.job, project=self.project, key=key,
                                           content_type="text/html", size_bytes=len(html))
        attempt = RenderAttempt.objects.create(crawl_page=page, project=self.project,
            token_hash=hashlib.sha256(f"token-{page.pk}".encode()).hexdigest(),
            request_hash=hashlib.sha256(b"request").hexdigest(), source_hash=page.content_hash,
            method_version=RENDER_METHOD_VERSION)
        return RenderedPageSnapshot.objects.create(attempt=attempt, crawl_page=page, project=self.project,
            rendered_artifact=artifact, content_hash=content_hash, text_hash=hashlib.sha256(text.encode()).hexdigest(),
            text_excerpt=text, comparison={"completeness": completeness}, duration_ms=10,
            method_version=RENDER_METHOD_VERSION)

    def test_ai_readiness_checks_use_stored_html_renders_and_headers(self):
        origin = "https://health.example.com"
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        now = timezone.now()
        home = self.page("/", b"<html><body>Welcome home, all of it in the server HTML.</body></html>",
                         structured_data=[{"@type": "WebSite"}], last_modified=http_date((now - timedelta(days=10)).timestamp()), **good)
        app = self.page("/app", b"<html><body><div id='root'></div></body></html>",
                        structured_data=[{"@type": "WebApplication"}], **good)
        unsure = self.page("/unsure", b"<html><body>Short</body></html>",
                           structured_data_errors=[{"block": 1, "category": "invalid_json"}],
                           last_modified=http_date((now + timedelta(days=400)).timestamp()), **good)
        self.page("/heavy", b"<html><body>" + b"a" * (1024 * 1024) + b"</body></html>",
                  last_modified="Wed, 21 Oct 2015 07:28:00 GMT", **good)
        CrawlPageSnapshot.objects.create(crawl_run=self.run, project=self.project,
            requested_url=origin + "/huge", error_category="response_too_large")
        self.render(home, "Welcome home, all of it in the server HTML.")
        self.render(app, "Rendered app text. " * 40)
        self.render(unsure, "x" * 800, completeness="unknown")  # an incomplete render is no evidence
        llms = origin + "/llms.txt"
        self.finish(discovery={"llms_txt": llms_txt.result(origin=origin, url=llms, state="missing", status_code=404,
                                                           final_url=llms, size=0)})
        first = build_site_health_snapshot(self.run.pk)
        rows = {row["issue_type"]: row for row in first.issues}
        # Site-level notice: listed on the llms.txt URL, never scored (not an evaluated page).
        self.assertEqual((rows[LLMS]["urls"], rows[LLMS]["unscored_urls"], rows[LLMS]["scored_urls"]), ([llms], 1, []))
        self.assertEqual((first.coverage["site_urls"], llms in first.coverage["evaluated_urls"]), ([llms], False))
        self.assertEqual(rows[JS]["urls"], [origin + "/app"])
        self.assertEqual((rows[HEAVY]["urls"], rows[HEAVY]["unscored_urls"]),
                         ([origin + "/heavy", origin + "/huge"], 1))  # over the fetch limit: listed, not scored
        self.assertEqual(rows[NO_LD]["urls"], [origin + "/heavy"])  # the invalid block is a Schema issue
        self.assertIn(origin + "/unsure", rows["schema_invalid_syntax_candidate"]["urls"])
        self.assertEqual(rows[STALE]["urls"], [origin + "/heavy"])  # future and recent dates are not stale
        self.assertFalse(set(ai_readiness.ISSUE_TYPES) & set(first.coverage["checks_not_run"]))
        self.assertEqual(set(first.coverage["checks_run"]) & set(ai_readiness.ISSUE_TYPES), set(ai_readiness.ISSUE_TYPES))
        self.assertFalse(llms in first.coverage["evaluated_urls"])
        # Four evaluated pages; /app and /heavy carry AI-readiness warnings: (1 + 0.5 + 1 + 0.5) / 4.
        self.assertEqual(first.areas["ai_readiness"], {"state": "evaluated", "score": 75, "band": "good"})
        recorded = {detector for _url, detector, _details, _variant
                    in findings.technical_candidates(project=self.project, source=first.diagnostics)}
        self.assertFalse(recorded & set(ai_readiness.ISSUE_TYPES))  # the Finding recorder is unchanged

        # A later crawl with no render and no Last-Modified header: those two checks did not run.
        # Its llms.txt is now a valid file, so that notice reads fixed (the crawl checked the same URL).
        self.run = self.crawl(self.project, origin)
        self.page("/", b"<html><body>Welcome home again.</body></html>", structured_data=[{"@type": "WebSite"}], **good)
        self.finish(discovery={"llms_txt": llms_txt.result(origin=origin, url=llms, state="present", status_code=200,
                                                           final_url=llms, size=20, content_type="text/plain")})
        second = build_site_health_snapshot(self.run.pk)
        self.assertEqual((second.issues, second.score), ([], 100))  # a clean crawl is stored (migration 0056)
        self.assertEqual(sorted(set(second.coverage["checks_not_run"]) & set(ai_readiness.ISSUE_TYPES)),
                         sorted([JS, STALE]))
        detail = snapshot_detail(second, [first, second])
        self.assertEqual(sorted(row["issue_type"] for row in detail["fixed_issue_types"]
                                if row["issue_type"] in ai_readiness.ISSUE_TYPES), sorted([HEAVY, NO_LD, LLMS]))
        fixed = {row["issue_type"]: row for row in detail["fixed_issue_types"]}
        # Neither /heavy nor /huge was evaluated again, so nothing reads as fixed.
        self.assertEqual((fixed[HEAVY]["history"], fixed[HEAVY]["fixed_urls"], fixed[HEAVY]["not_reevaluated_urls"]),
                         ([2, 0], [], [origin + "/heavy", origin + "/huge"]))
        self.assertEqual((fixed[LLMS]["history"], fixed[LLMS]["fixed_urls"], fixed[LLMS]["not_reevaluated_urls"]),
                         ([1, 0], [llms], []))
        self.assertEqual(effective_health(second)["areas"]["ai_readiness"]["score"], 100)

        # A third crawl whose llms.txt fetch failed: the check did not run, so nothing is new or fixed.
        self.run = self.crawl(self.project, origin)
        self.page("/", b"<html><body>Welcome home again.</body></html>", structured_data=[{"@type": "WebSite"}], **good)
        self.finish(discovery={"llms_txt": llms_txt.result(origin=origin, url=llms, state="failed", reason="dns_error")})
        third = build_site_health_snapshot(self.run.pk)
        self.assertIn(LLMS, third.coverage["checks_not_run"])
        self.assertEqual(third.coverage["site_urls"], [])
        self.assertEqual(snapshot_detail(third, [first, second, third])["fixed_issue_types"], [])

    def test_snapshot_stays_inside_its_project(self):
        self.page("/", b"<html>home</html>")
        self.finish()
        snapshot = build_site_health_snapshot(self.run.pk)
        stranger = get_user_model().objects.create_user("other-health@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other org")
        other = create_project(organization=other_org, user=stranger, name="Other project",
                               canonical_origin="https://other.example.com")
        with self.assertRaises(ValidationError):
            SiteHealthSnapshot.objects.create(project=other, crawl_run=self.run, diagnostics=snapshot.diagnostics,
                method_version="site-health-test", score=None, band="not_scored")
        other_run = self.crawl(other, "https://other.example.com", actor=stranger)
        with self.assertRaises(ValidationError):
            SiteHealthSnapshot.objects.create(project=other, crawl_run=other_run, diagnostics=snapshot.diagnostics,
                method_version="site-health-test", score=None, band="not_scored")
        self.assertEqual(SiteHealthSnapshot.objects.filter(project=other).count(), 0)

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def post(self, client, path, crawl_run_id):
        return client.post(path, data=json.dumps({"crawl_run_id": crawl_run_id}), content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def test_api_builds_on_manager_post_and_compares_two_crawls_for_viewers(self):
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/broken", b"broken", status_code=500, **good)
        self.finish()
        first = self.run
        self.run = self.crawl(self.project, "https://health.example.com")
        self.page("/", b"<html>home v2</html>", meta_description="d" * 80)
        self.page("/broken", b"<html>fixed</html>", **good)
        self.finish()
        second = self.run
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        compare = base + "compare/"
        owner = self.client_for(self.owner)
        viewer_user = get_user_model().objects.create_user("health-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        # Viewers read but never build; reads never build either.
        self.assertEqual(self.post(viewer, base, first.pk).status_code, 403)
        self.assertEqual(viewer.get(compare, {"base": first.pk, "target": second.pk}).status_code, 404)
        self.assertFalse(SiteHealthSnapshot.objects.exists())
        self.assertEqual(self.post(owner, base, first.pk).status_code, 201)
        self.assertEqual(self.post(owner, base, first.pk).status_code, 200)
        self.assertEqual(self.post(owner, base, second.pk).status_code, 201)
        listing = viewer.get(base)
        self.assertEqual(listing.status_code, 200)
        self.assertIn("no-store", listing["Cache-Control"])
        self.assertEqual({row["crawl_run_id"] for row in listing.json()["snapshots"]}, {first.pk, second.pk})
        self.assertEqual(listing.json()["methodology"]["method_version"], METHOD_VERSION)
        response = viewer.get(compare, {"base": first.pk, "target": second.pk})
        self.assertEqual(response.status_code, 200, response.content)
        rows = {row["issue_type"]: row for row in response.json()["issue_types"]}
        self.assertEqual(rows["observed_http_error_candidate"]["fixed_urls"], ["https://health.example.com/broken"])
        self.assertEqual(rows["raw_title_missing_candidate"]["new_urls"], ["https://health.example.com/"])
        self.assertEqual(response.json()["base"]["crawl_run_id"], first.pk)
        for query in ({"base": first.pk, "target": first.pk}, {"base": first.pk}, {"base": "x", "target": second.pk},
                      {"base": first.pk, "target": second.pk, "extra": 1}):
            self.assertEqual(viewer.get(compare, query).status_code, 400, query)
        self.assertEqual(self.post(owner, base, 0).status_code, 400)

    def test_detail_follows_crawl_order_and_lists_unscored_crawls(self):
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/broken", b"broken", status_code=500, **good)
        self.finish()
        first = self.run
        self.run = self.crawl(self.project, "https://health.example.com")
        self.page("/", b"<html>home v2</html>", meta_description="d" * 80)
        self.page("/broken", b"<html>fixed</html>", **good)
        self.finish()
        second = self.run
        running = self.crawl(self.project, "https://health.example.com")
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        viewer_user = get_user_model().objects.create_user("detail-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        listing = viewer.get(base).json()
        self.assertEqual([row["crawl_run_id"] for row in listing["unscored_crawls"]], [second.pk, first.pk])
        self.assertNotIn(running.pk, [row["crawl_run_id"] for row in listing["unscored_crawls"]])
        # Reads never build: an unscored crawl, a running crawl and an out-of-range id are not found.
        for crawl_id in (second.pk, running.pk, 10 ** 17, 10 ** 20):
            self.assertEqual(viewer.get(f"{base}{crawl_id}/").status_code, 404, crawl_id)
        self.assertFalse(SiteHealthSnapshot.objects.exists())
        # Build the newer crawl first: "previous" still follows crawl completion, not build order.
        build_site_health_snapshot(second.pk)
        build_site_health_snapshot(first.pk)
        self.assertEqual(viewer.get(base).json()["unscored_crawls"], [])
        response = viewer.get(f"{base}{second.pk}/")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        detail = response.json()
        self.assertEqual((detail["snapshot"]["crawl_run_id"], detail["previous"]["crawl_run_id"]),
                         (second.pk, first.pk))
        self.assertEqual([item["crawl_run_id"] for item in detail["score_history"]], [first.pk, second.pk])
        rows = {row["issue_type"]: row for row in detail["issues"]}
        missing = rows["raw_title_missing_candidate"]
        self.assertEqual((missing["urls"], missing["history"], missing["change"]["new"]),
                         (["https://health.example.com/"], [0, 1], 1))
        fixed = {row["issue_type"]: row for row in detail["fixed_issue_types"]}
        self.assertEqual(fixed["observed_http_error_candidate"]["fixed_urls"], ["https://health.example.com/broken"])
        self.assertEqual(fixed["observed_http_error_candidate"]["history"], [1, 0])
        earliest = viewer.get(f"{base}{first.pk}/").json()
        self.assertIsNone(earliest["previous"])
        self.assertTrue(all(row["change"] is None for row in earliest["issues"]))
        self.assertEqual(viewer.post(f"{base}{first.pk}/", HTTP_X_CSRFTOKEN=viewer.cookies["csrftoken"].value)
                         .status_code, 405)

    def test_api_keeps_crawls_and_snapshots_inside_their_project(self):
        self.page("/", b"<html>home</html>")
        self.finish()
        own = self.run
        stranger = get_user_model().objects.create_user("other-health@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other org")
        other = create_project(organization=other_org, user=stranger, name="Other project",
                               canonical_origin="https://health.example.com")
        owner_state = (self.project, self.organization, self.run)
        self.project, self.organization = other, other_org
        self.run = self.crawl(other, "https://health.example.com", actor=stranger)
        self.page("/", b"<html>other</html>")
        self.finish()
        foreign = self.run
        self.project, self.organization, self.run = owner_state
        build_site_health_snapshot(own.pk)
        build_site_health_snapshot(foreign.pk)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        owner, outsider = self.client_for(self.owner), self.client_for(stranger)
        self.assertEqual(outsider.get(base).status_code, 404)
        self.assertEqual(outsider.get(base + "compare/", {"base": own.pk, "target": foreign.pk}).status_code, 404)
        self.assertEqual(self.post(owner, base, foreign.pk).status_code, 404)
        self.assertEqual(owner.get(base + "compare/", {"base": own.pk, "target": foreign.pk}).status_code, 404)
        self.assertEqual(owner.get(base + "compare/", {"base": foreign.pk, "target": own.pk}).status_code, 404)
        self.assertEqual([row["crawl_run_id"] for row in owner.get(base).json()["snapshots"]], [own.pk])
        wrong_org = f"/api/organizations/{other_org.pk}/projects/{self.project.pk}/site-health/"
        self.assertEqual(owner.get(wrong_org).status_code, 404)
        # Detail: a foreign crawl's snapshot is not found under this project, and outsiders cannot read ours.
        self.assertEqual(owner.get(f"{base}{own.pk}/").status_code, 200)
        self.assertEqual(owner.get(f"{base}{foreign.pk}/").status_code, 404)
        self.assertEqual(outsider.get(f"{base}{own.pk}/").status_code, 404)
        self.assertEqual(owner.get(f"{base}{own.pk}/").json()["score_history"][0]["crawl_run_id"], own.pk)
        self.assertEqual(len(owner.get(f"{base}{own.pk}/").json()["score_history"]), 1)
        other_base = f"/api/organizations/{other_org.pk}/projects/{other.pk}/site-health/"
        self.run = self.crawl(other, "https://health.example.com", actor=stranger)
        self.finish()
        foreign_unscored, self.run = self.run, owner_state[2]
        self.assertEqual(owner.get(base).json()["unscored_crawls"], [])
        self.assertEqual([row["crawl_run_id"] for row in outsider.get(other_base).json()["unscored_crawls"]],
                         [foreign_unscored.pk])
        self.assertEqual(outsider.get(f"{other_base}{own.pk}/").status_code, 404)

    def test_manager_suppresses_with_a_reason_and_revokes_and_viewers_only_read(self):
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/broken", b"broken", status_code=500, **good)
        self.finish()
        snapshot = build_site_health_snapshot(self.run.pk)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        path = base + "suppressions/"
        owner = self.client_for(self.owner)
        viewer_user = get_user_model().objects.create_user("supp-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        member_user = get_user_model().objects.create_user("supp-member@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=member_user,
                                              role=MembershipRole.MEMBER)
        member = self.client_for(member_user)

        def send(client, url, data=None):
            return client.post(url, data=json.dumps(data) if data is not None else "", content_type="application/json",
                               HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

        broken = "https://health.example.com/broken"
        valid = {"issue_type": "observed_http_error_candidate", "url": broken, "reason": "  Retired page, 410 soon. "}
        self.assertEqual(send(viewer, path, valid).status_code, 403)
        self.assertEqual(send(member, path, valid).status_code, 403)
        for bad in ({**valid, "reason": "   "}, {**valid, "reason": "r" * 501}, {**valid, "issue_type": "made_up"},
                    {**valid, "issue_type": "poor_crux_field_lcp_candidate"},
                    {**valid, "url": "https://other.example.com/broken"}, {**valid, "url": broken + "?q=1"},
                    {**valid, "extra": 1}, {"issue_type": valid["issue_type"], "url": broken}, [valid]):
            self.assertEqual(send(owner, path, bad).status_code, 400, bad)
        self.assertFalse(SiteHealthSuppression.objects.exists())
        created = send(owner, path, valid)
        self.assertEqual(created.status_code, 201, created.content)
        item = created.json()["suppression"]
        self.assertEqual((item["reason"], item["scope"], item["created_by"], item["active"]),
                         ("Retired page, 410 soon.", "url", "you", True))
        self.assertNotIn(self.owner.email.encode(), created.content)
        row = SiteHealthSuppression.objects.get()
        self.assertEqual((row.actor, row.project, row.url), (self.owner, self.project, broken))
        self.assertIsNotNone(row.created_at)
        self.assertEqual(send(owner, path, valid).status_code, 409)
        listing = viewer.get(path).json()["suppressions"]
        self.assertEqual((len(listing), listing[0]["created_by"]), (1, "another_member"))
        summary = viewer.get(base).json()["snapshots"][0]
        self.assertEqual(summary["stored_score"], snapshot.score)
        self.assertGreater(summary["score"], snapshot.score)
        self.assertEqual(SiteHealthSnapshot.objects.get(pk=snapshot.pk).score, snapshot.score)  # stored row unchanged

        revoke = path + f"{row.pk}/revoke/"
        self.assertEqual(send(viewer, revoke).status_code, 403)
        self.assertEqual(send(member, revoke).status_code, 403)
        revoked = send(owner, revoke)
        self.assertEqual(revoked.status_code, 200, revoked.content)
        self.assertEqual((revoked.json()["suppression"]["active"], revoked.json()["suppression"]["revoked_by"]),
                         (False, "you"))
        row.refresh_from_db()
        self.assertEqual(row.revoked_by, self.owner)
        self.assertIsNotNone(row.revoked_at)
        self.assertEqual(send(owner, revoke).status_code, 404)
        self.assertEqual(viewer.get(base).json()["snapshots"][0]["score"], snapshot.score)
        # Reversible both ways: the same issue can be suppressed again, and history keeps both rows.
        self.assertEqual(send(owner, path, {**valid, "url": None}).status_code, 201)
        self.assertEqual(send(owner, path, valid).status_code, 201)
        self.assertEqual(SiteHealthSuppression.objects.filter(revoked_at__isnull=True).count(), 2)
        self.assertEqual([entry["active"] for entry in viewer.get(path).json()["suppressions"]], [True, True, False])

    def test_suppressions_stay_inside_their_project(self):
        self.page("/broken", b"broken", status_code=500)
        self.finish()
        own_snapshot = build_site_health_snapshot(self.run.pk)
        stranger = get_user_model().objects.create_user("supp-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other supp org")
        other = create_project(organization=other_org, user=stranger, name="Other supp project",
                               canonical_origin="https://health.example.com")
        foreign = SiteHealthSuppression.objects.create(project=other, issue_type="observed_http_error_candidate",
                                                       reason="Other tenant's choice", actor=stranger)
        own_base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        owner, outsider = self.client_for(self.owner), self.client_for(stranger)
        # Another project's whole-type suppression never changes this project's score.
        self.assertEqual(owner.get(own_base).json()["snapshots"][0]["score"], own_snapshot.score)
        self.assertEqual(owner.get(own_base + "suppressions/").json()["suppressions"], [])
        response = owner.post(own_base + f"suppressions/{foreign.pk}/revoke/",
                              HTTP_X_CSRFTOKEN=owner.cookies["csrftoken"].value)
        self.assertEqual(response.status_code, 404)
        foreign.refresh_from_db()
        self.assertIsNone(foreign.revoked_at)
        self.assertEqual(outsider.get(own_base + "suppressions/").status_code, 404)
        outsider_post = outsider.post(own_base + "suppressions/", content_type="application/json",
                                      data=json.dumps({"issue_type": "observed_http_error_candidate", "reason": "x"}),
                                      HTTP_X_CSRFTOKEN=outsider.cookies["csrftoken"].value)
        self.assertEqual(outsider_post.status_code, 404)
        self.assertFalse(SiteHealthSuppression.objects.filter(project=self.project).exists())

    def test_segments_are_manager_saved_project_scoped_and_leave_the_default_response_unchanged(self):
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/blog/post", b"broken", status_code=500, **good)
        self.page("/blogger", b"<html>untitled</html>", meta_description="d" * 80)
        self.finish()
        build_site_health_snapshot(self.run.pk)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        path = base + "segments/"
        owner = self.client_for(self.owner)
        viewer_user = get_user_model().objects.create_user("seg-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        member_user = get_user_model().objects.create_user("seg-member@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=member_user,
                                              role=MembershipRole.MEMBER)
        member = self.client_for(member_user)

        def send(client, url, data):
            return client.post(url, data=json.dumps(data), content_type="application/json",
                               HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

        def delete(client, url):
            return client.delete(url, HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

        before = viewer.get(base).json()
        before_detail = viewer.get(f"{base}{self.run.pk}/").json()
        valid = {"name": "  Blog ", "path_prefix": "/blog/"}
        self.assertEqual(send(viewer, path, valid).status_code, 403)
        self.assertEqual(send(member, path, valid).status_code, 403)
        for bad in ({**valid, "path_prefix": "/"}, {**valid, "path_prefix": "blog"}, {**valid, "path_prefix": "/b?x"},
                    {**valid, "name": " "}, {**valid, "name": "n" * 81}, {**valid, "extra": 1},
                    {"name": "Blog"}, {**valid, "path_prefix": 3}, [valid]):
            self.assertEqual(send(owner, path, bad).status_code, 400, bad)
        self.assertFalse(SiteHealthSegment.objects.exists())
        created = send(owner, path, valid)
        self.assertEqual(created.status_code, 201, created.content)
        segment = created.json()["segment"]
        self.assertEqual((segment["name"], segment["path_prefix"], segment["created_by"]), ("Blog", "/blog", "you"))
        self.assertNotIn(self.owner.email.encode(), created.content)
        self.assertEqual(send(owner, path, {"name": "Again", "path_prefix": "/blog"}).status_code, 409)
        listing = viewer.get(path).json()
        self.assertEqual(([item["created_by"] for item in listing["segments"]], listing["max_segments"]),
                         (["another_member"], MAX_SEGMENTS))

        # Without ?segment= the list and detail are exactly what they were before any segment existed.
        self.assertEqual(viewer.get(base).json(), before)
        self.assertEqual(viewer.get(f"{base}{self.run.pk}/").json(), before_detail)
        self.assertNotIn("segment", before)
        scoped = viewer.get(base, {"segment": segment["segment_id"]}).json()
        self.assertEqual((scoped["segment"]["path_prefix"], scoped["snapshots"][0]["pages_evaluated"]), ("/blog", 1))
        self.assertEqual(scoped["snapshots"][0]["score"], 0)  # /blog/post is a 500; /blogger is outside
        detail = viewer.get(f"{base}{self.run.pk}/", {"segment": segment["segment_id"]}).json()
        rows = {row["issue_type"]: row for row in detail["issues"]}
        self.assertNotIn("raw_title_missing_candidate", rows)  # /blogger is outside the segment
        self.assertTrue(all(row["urls"] == ["https://health.example.com/blog/post"] for row in rows.values()))
        self.assertEqual(rows["observed_http_error_candidate"]["affected_urls"], 1)
        whole = {row["issue_type"] for row in before_detail["issues"]}
        self.assertIn("raw_title_missing_candidate", whole)
        self.assertTrue(detail["segment_counts_exact"])
        for value in ("abc", "0", "-1", ""):
            self.assertEqual(viewer.get(base, {"segment": value}).status_code, 400, value)
        self.assertEqual(viewer.get(base + "compare/", {"base": 1, "target": 2, "segment": "abc"}).status_code, 400)
        self.assertEqual(viewer.get(base + "compare/", {"base": 1, "target": 2, "segment": 10 ** 6}).status_code,
                         404)

        # Another project's segment is not found here, never read as the whole site.
        stranger = get_user_model().objects.create_user("seg-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other seg org")
        other = create_project(organization=other_org, user=stranger, name="Other seg project",
                               canonical_origin="https://health.example.com")
        foreign = SiteHealthSegment.objects.create(project=other, name="Theirs", path_prefix="/shop",
                                                   created_by=stranger)
        self.assertEqual(owner.get(base, {"segment": foreign.pk}).status_code, 404)
        self.assertEqual(owner.get(f"{base}{self.run.pk}/", {"segment": foreign.pk}).status_code, 404)
        self.assertEqual(owner.get(base + "compare/", {"base": self.run.pk, "target": self.run.pk + 1,
                                                       "segment": foreign.pk}).status_code, 404)
        self.assertEqual([item["segment_id"] for item in owner.get(path).json()["segments"]], [segment["segment_id"]])
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(path).status_code, 404)
        self.assertEqual(send(outsider, path, valid).status_code, 404)
        self.assertEqual(delete(owner, f"{path}{foreign.pk}/").status_code, 404)
        self.assertTrue(SiteHealthSegment.objects.filter(pk=foreign.pk).exists())

        own = f"{path}{segment['segment_id']}/"
        self.assertEqual(delete(viewer, own).status_code, 403)
        self.assertEqual(delete(member, own).status_code, 403)
        self.assertEqual(owner.get(own).status_code, 405)
        self.assertEqual(delete(owner, own).status_code, 200)
        self.assertEqual(delete(owner, own).status_code, 404)
        self.assertEqual(viewer.get(base, {"segment": segment["segment_id"]}).status_code, 404)
        self.assertEqual(viewer.get(base).json(), before)
        for index in range(MAX_SEGMENTS):
            self.assertEqual(send(owner, path, {"name": f"S{index}", "path_prefix": f"/s{index}"}).status_code, 201)
        self.assertEqual(send(owner, path, {"name": "One more", "path_prefix": "/more"}).status_code, 400)

    def test_custom_issues_are_manager_saved_project_scoped_listed_and_never_scored(self):
        origin = "https://health.example.com"
        good = {"title": "A descriptive page title", "meta_description": "d" * 80}
        self.page("/", b"<html>home</html>", **good)
        self.page("/untitled", b"<html>untitled</html>", meta_description="d" * 80)
        self.page("/blog/post", b"<html>post</html>", meta_description="d" * 80)
        # Two pages evaluate to /new: the redirected one is stored first, so its facts win the URL.
        CrawlPageSnapshot.objects.create(crawl_run=self.run, project=self.project, requested_url=origin + "/old",
            final_url=origin + "/new", status_code=200, redirect_chain=[{"url": origin + "/old", "status": 301}],
            **good)
        self.page("/new", b"<html>new</html>", **good)
        self.finish()
        first = self.run
        build_site_health_snapshot(first.pk)
        self.run = self.crawl(self.project, origin)
        self.page("/", b"<html>home v2</html>", meta_description="d" * 80)
        self.page("/untitled", b"<html>titled</html>", **good)
        self.finish()
        second = self.run
        build_site_health_snapshot(second.pk)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/site-health/"
        path = base + "custom-issues/"
        owner = self.client_for(self.owner)
        viewer_user = get_user_model().objects.create_user("custom-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        member_user = get_user_model().objects.create_user("custom-member@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=member_user,
                                              role=MembershipRole.MEMBER)
        member = self.client_for(member_user)

        def send(client, url, data):
            return client.post(url, data=json.dumps(data), content_type="application/json",
                               HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

        def delete(client, url):
            return client.delete(url, HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

        before = viewer.get(f"{base}{second.pk}/").json()
        self.assertEqual(before["custom_issues"], [])
        valid = {"name": " Missing title ", "severity": "warning",
                 "conditions": [{"field": "title", "operator": "is_empty"}]}
        self.assertEqual(send(viewer, path, valid).status_code, 403)
        self.assertEqual(send(member, path, valid).status_code, 403)
        for bad in ({**valid, "severity": "critical"}, {**valid, "name": " "}, {**valid, "name": "n" * 81},
                    {**valid, "conditions": []}, {**valid, "conditions": "title"}, {**valid, "extra": 1},
                    {"name": "x", "severity": "error"}, {**valid, "severity": 1}, [valid],
                    {**valid, "conditions": [{"field": "title", "operator": "regex", "value": ".*"}]}):
            self.assertEqual(send(owner, path, bad).status_code, 400, bad)
        self.assertFalse(SiteHealthCustomIssue.objects.exists())
        created = send(owner, path, valid)
        self.assertEqual(created.status_code, 201, created.content)
        item = created.json()["custom_issue"]
        self.assertEqual((item["name"], item["created_by"], item["scored"]), ("Missing title", "you", False))
        self.assertNotIn(self.owner.email.encode(), created.content)
        self.assertEqual(send(owner, path, {**valid, "severity": "error"}).status_code, 409)
        listing = viewer.get(path).json()
        self.assertEqual(listing["custom_issues"][0]["created_by"], "another_member")
        self.assertEqual((listing["grammar"]["number_fields"][0], listing["grammar"]["max_conditions"]),
                         ("status_code", 10))

        # Listed per crawl in its own list; the score, issue rows and suppressions are untouched.
        after = viewer.get(f"{base}{second.pk}/").json()
        self.assertEqual({key: value for key, value in after.items() if key != "custom_issues"},
                         {key: value for key, value in before.items() if key != "custom_issues"})
        row = after["custom_issues"][0]
        self.assertEqual((row["custom_issue_id"], row["scored"], row["urls"], row["history"]),
                         (item["custom_issue_id"], False, [origin + "/"], [2, 1]))
        # /untitled got its title back (fixed); /blog/post was not crawled again (not re-evaluated).
        self.assertEqual(row["change"], {"new": 1, "fixed": 1, "not_reevaluated": 1, "persisting": 0, "exact": True})
        older = viewer.get(f"{base}{first.pk}/").json()["custom_issues"][0]
        self.assertEqual((older["urls"], older["change"]), ([origin + "/blog/post", origin + "/untitled"], None))
        redirected = send(owner, path, {"name": "Redirected", "severity": "notice",
                                        "conditions": [{"field": "redirect_count", "operator": "gte", "value": 1}]})
        self.assertEqual(redirected.status_code, 201, redirected.content)
        rows = {entry["name"]: entry for entry in viewer.get(f"{base}{first.pk}/").json()["custom_issues"]}
        self.assertEqual((rows["Redirected"]["urls"], rows["Redirected"]["history"]), ([origin + "/new"], [1]))
        self.assertEqual(delete(owner, f"{path}{redirected.json()['custom_issue']['custom_issue_id']}/").status_code,
                         200)
        self.assertEqual(send(owner, base + "suppressions/", {"issue_type": "Missing title", "reason": "x"}).status_code,
                         400)
        segment = send(owner, base + "segments/", {"name": "Blog", "path_prefix": "/blog"}).json()["segment"]
        scoped = viewer.get(f"{base}{first.pk}/", {"segment": segment["segment_id"]}).json()["custom_issues"][0]
        self.assertEqual((scoped["urls"], scoped["history"]), ([origin + "/blog/post"], [1]))

        # Another project's custom issue is never evaluated or deleted here.
        stranger = get_user_model().objects.create_user("custom-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other custom org")
        other = create_project(organization=other_org, user=stranger, name="Other custom project",
                               canonical_origin="https://health.example.com")
        foreign = SiteHealthCustomIssue.objects.create(project=other, name="Theirs", severity="error",
            conditions=[{"field": "url", "operator": "contains", "value": "health", }], created_by=stranger)
        self.assertEqual(len(owner.get(f"{base}{second.pk}/").json()["custom_issues"]), 1)
        self.assertEqual([entry["custom_issue_id"] for entry in owner.get(path).json()["custom_issues"]],
                         [item["custom_issue_id"]])
        self.assertEqual(delete(owner, f"{path}{foreign.pk}/").status_code, 404)
        self.assertTrue(SiteHealthCustomIssue.objects.filter(pk=foreign.pk).exists())
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(path).status_code, 404)
        self.assertEqual(send(outsider, path, valid).status_code, 404)

        own = f"{path}{item['custom_issue_id']}/"
        self.assertEqual(delete(viewer, own).status_code, 403)
        self.assertEqual(delete(member, own).status_code, 403)
        self.assertEqual(owner.get(own).status_code, 405)
        self.assertEqual(delete(owner, own).status_code, 200)
        self.assertEqual(delete(owner, own).status_code, 404)
        self.assertEqual(viewer.get(f"{base}{second.pk}/").json(), before)
        for index in range(MAX_CUSTOM_ISSUES):
            self.assertEqual(send(owner, path, {**valid, "name": f"C{index}"}).status_code, 201)
        self.assertEqual(send(owner, path, {**valid, "name": "One more"}).status_code, 400)

    def test_incomplete_crawl_cannot_be_scored(self):
        self.page("/", b"<html>home</html>")
        with self.assertRaises(ValidationError):
            build_site_health_snapshot(self.run.pk)
        self.assertFalse(SiteHealthSnapshot.objects.exists())
