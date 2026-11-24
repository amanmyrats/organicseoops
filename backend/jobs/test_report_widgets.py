from datetime import date, datetime, timedelta, timezone as dt_timezone
from unittest.mock import patch
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from integrations.search_console import queue_search_console_csv_import
from integrations.services import create_connection
from cryptography.fernet import Fernet

from tenancy.models import ProjectConfiguration
from tenancy.services import create_organization, create_project

from .models import CrawlPageSnapshot, JobRun, JobStatus, RankObservation, TrackedKeyword
from .report_documents import create_report_document
from .report_widgets import (MAX_AI_GROUPS, MAX_ISSUE_ROWS, MAX_KEY_CHARS, MAX_LABEL_CHARS, MAX_TOP_ROWS, WIDGET_KEYS,
                             WIDGETS_METHOD, ai_visibility_widget, build_widget, site_health_widget, source_id_of)
from .services import execute_job
from .site_health import CRAWL_ISSUES, METHOD_VERSION, effective_health
from .test_site_health import BLOG, BLOG_POST, SHOP, stored
from . import (test_backlink_compare as compare_fixtures, test_crawl_pages_compare as pages_fixtures,
               test_dataforseo_profiles as profiles,
               test_traffic_estimate as traffic_fixtures, test_visibility_collection as collection_fixtures,
               test_visibility_entities as entity_fixtures)
from .visibility_prompts import review_prompt_set


class SiteHealthWidgetTests(SimpleTestCase):
    def test_widget_is_a_dated_frozen_read_with_evidence_label_and_limits(self):
        snapshot = stored(7, pages=[BLOG, BLOG_POST, SHOP], project_id=3, issues={
            "observed_http_error_candidate": [BLOG, SHOP], "raw_title_short_candidate": [BLOG_POST]})
        widget = site_health_widget(snapshot)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual((widget["kind"], widget["method"]), ("site_health", f"{WIDGETS_METHOD}/site_health/{METHOD_VERSION}"))
        self.assertEqual(widget["as_of"], snapshot.crawl_run.completed_at.date().isoformat())
        self.assertEqual(widget["source"], {"site_health_snapshot_id": 7, "crawl_run_id": 7, "method_version": METHOD_VERSION})
        self.assertIn("not_ranking_proof", widget["evidence_label"])
        self.assertTrue(widget["limitations"])
        data = widget["data"]
        expected = effective_health(snapshot)
        self.assertEqual((data["score"], data["band"], data["stored_score"], data["pages_evaluated"]),
                         (expected["score"], expected["band"], snapshot.score, 3))
        self.assertEqual(data["coverage_state"], "complete_for_crawl_scope")
        self.assertEqual([row["issue_type"] for row in data["issues"]],
                         ["observed_http_error_candidate", "raw_title_short_candidate"])
        self.assertEqual((data["issues"][0]["affected_urls"], data["issues_total"], data["suppressions_applied"]), (2, 2, 0))
        self.assertNotIn("urls", data["issues"][0])  # the payload carries counts, never crawled URL lists

    def test_suppressions_adjust_the_score_but_keep_the_stored_one(self):
        snapshot = stored(1, pages=[BLOG, SHOP], issues={"observed_http_error_candidate": [BLOG, SHOP]})
        plain = site_health_widget(snapshot)["data"]
        adjusted = site_health_widget(snapshot, [("observed_http_error_candidate", None)])["data"]
        self.assertGreater(adjusted["score"], plain["score"])
        self.assertEqual((adjusted["stored_score"], adjusted["suppressions_applied"]), (plain["score"], 1))
        self.assertEqual((adjusted["issues"], adjusted["issues_total"]), ([], 0))

    def test_unscored_and_partial_snapshots_stay_honest_and_issue_rows_are_bounded(self):
        empty = site_health_widget(stored(2, pages=[], issues={}))["data"]
        self.assertEqual((empty["score"], empty["band"], empty["pages_evaluated"]), (None, "not_scored", 0))
        self.assertTrue(all(area["state"] == "not_evaluated" for area in empty["areas"].values()))
        partial = site_health_widget(stored(3, pages=[BLOG], issues={}, coverage_state="partial"))["data"]
        self.assertEqual(partial["coverage_state"], "partial")
        many = {name: [BLOG] for name in list(CRAWL_ISSUES)[:MAX_ISSUE_ROWS + 4]
                if not CRAWL_ISSUES[name]["complete_coverage_only"]}
        big = site_health_widget(stored(4, pages=[BLOG], issues=many))["data"]
        self.assertEqual(len(big["issues"]), min(len(many), MAX_ISSUE_ROWS))
        self.assertEqual(big["issues_total"], len(many))


class BuildWidgetTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = get_user_model().objects.create_user("widgets@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Widgets org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Widgets project",
                                      canonical_origin="https://widgets.example.com")

    def test_unknown_kind_and_unknown_or_malformed_source_are_rejected(self):
        for kind, source_id in (("keyword_magic", 1), ("site_health", 999999), ("site_health", 0),
                                ("site_health", True), ("site_health", "1"), ("site_health", None)):
            with self.assertRaises(ValidationError, msg=(kind, source_id)):
                build_widget(self.project, kind, source_id)

    def test_loaded_widget_must_match_its_kind_and_shape(self):
        bad = {"kind": "site_health", "extra": 1}
        with patch.dict("jobs.report_widgets.WIDGETS", {"site_health": lambda project, source_id: bad}):
            with self.assertRaises(ValidationError):
                build_widget(self.project, "site_health", 1)
        good = site_health_widget(stored(1, pages=[BLOG], issues={}))
        with patch.dict("jobs.report_widgets.WIDGETS", {"site_health": lambda project, source_id: good}):
            self.assertEqual(build_widget(self.project, "site_health", 1), good)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/csv"}))
class SearchConsoleWidgetTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        users = get_user_model().objects
        self.owner = users.create_user("gsc-widget@example.com", password="test-password")
        self.other = users.create_user("gsc-widget-other@example.com", password="test-password")
        for user in (self.owner, self.other):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="GSC widget org")
        self.project = create_project(organization=self.organization, user=self.owner, name="GSC widget site",
                                      canonical_origin="https://gscwidget.example")
        self.connection = self.connect(self.owner, self.project, "https://gscwidget.example/")
        self.end = timezone.now().astimezone(ZoneInfo("America/Los_Angeles")).date() - timedelta(days=4)

    def connect(self, user, project, property_id):
        return create_connection(
            project=project, user=user, provider="google_search_console", external_property_id=property_id,
            capabilities=["csv_import", "api_sync", "query_metrics", "page_metrics"],
            available_dimensions=["date", "query", "page"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1", timezone="America/Los_Angeles")

    def import_csv(self, content, *, start, end, granularity=None):
        job = queue_search_console_csv_import(connection=self.connection, user=self.owner, content=content,
                                              date_start=start, date_end=end, date_granularity=granularity)
        self.assertTrue(execute_job(job.pk))

    def import_two_covered_windows(self):
        start = self.end - timedelta(days=55)
        rows = "".join(f"{(start + timedelta(days=offset)).isoformat()},{1 if offset < 28 else 2},10,"
                       f"{'10%' if offset < 28 else '20%'},3\n" for offset in range(56))
        self.import_csv(("Date,Clicks,Impressions,CTR,Position\n" + rows).encode(), start=start, end=self.end,
                        granularity="day")
        queries = "".join(f"query {number},{20 - number},100,10%,2\n" for number in range(MAX_TOP_ROWS + 2))
        queries += f"{'x' * (MAX_KEY_CHARS + 100)},1,100,1%,9\n"
        self.import_csv(("Top queries,Clicks,Impressions,CTR,Position\n" + queries).encode(), start=start, end=self.end)

    def test_widget_freezes_the_28_day_totals_change_and_bounded_top_rows(self):
        self.import_two_covered_windows()
        widget = build_widget(self.project, "search_console_summary", self.connection.pk)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual(widget["method"], f"{WIDGETS_METHOD}/search_console_summary/gsc-performance-summary-v1")
        self.assertEqual((widget["as_of"], source_id_of(widget)), (self.end.isoformat(), self.connection.pk))
        self.assertEqual(widget["source"]["property"], self.connection.external_property_id)
        self.assertIn("top_rows_only", widget["evidence_label"])
        self.assertTrue(widget["limitations"])
        data = widget["data"]
        self.assertEqual((data["window_days"], data["observed_days"], data["clicks"], data["impressions"], data["ctr"]),
                         (28, 28, 56, 280, "0.200000"))
        self.assertEqual((data["previous"]["clicks"], data["change"]), (28, {"clicks": 28, "impressions": 0}))
        self.assertEqual((data["coverage"], data["missing_days"], data["scope_state"]), ("top_rows_only", "unknown", "valid"))
        rows = data["top_queries"]["rows"]
        self.assertEqual(len(rows), MAX_TOP_ROWS)
        self.assertEqual(rows[0]["key"], "query 0")
        self.assertIsNone(data["top_pages"])  # no page report stored: absent, not an empty list
        self.assertLessEqual(max(len(row["key"]) for row in rows), MAX_KEY_CHARS)

    def test_change_is_unknown_without_a_fully_covered_previous_window(self):
        day = self.end - timedelta(days=1)
        self.import_csv(f"Date,Clicks,Impressions,CTR,Position\n{day.isoformat()},3,30,10%,4\n".encode(),
                        start=day, end=day, granularity="day")
        data = build_widget(self.project, "search_console_summary", self.connection.pk)["data"]
        self.assertEqual((data["observed_days"], data["clicks"], data["previous"], data["change"]), (1, 3, None, None))

    def test_foreign_unstored_or_malformed_sources_are_rejected_and_a_document_freezes_the_widget(self):
        for source_id in (999999, 0, True, "1", None):
            with self.assertRaises(ValidationError, msg=source_id):
                build_widget(self.project, "search_console_summary", source_id)
        with self.assertRaises(ValidationError):  # a source with no stored daily totals
            build_widget(self.project, "search_console_summary", self.connection.pk)
        other_org = create_organization(user=self.other, name="Other GSC org")
        other_project = create_project(organization=other_org, user=self.other, name="Other GSC site",
                                       canonical_origin="https://othergsc.example")
        foreign = self.connect(self.other, other_project, "https://othergsc.example/")
        with self.assertRaises(ValidationError):  # this project's id is not valid for the other project, and vice versa
            build_widget(self.project, "search_console_summary", foreign.pk)
        with self.assertRaises(ValidationError):
            build_widget(other_project, "search_console_summary", self.connection.pk)
        self.import_two_covered_windows()
        sources = [{"kind": "search_console_summary", "source_id": self.connection.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="gsc-widget-1",
                                          template="custom", title="Search", sources=sources)
        self.assertTrue(created)
        self.assertEqual(document.widgets[0]["data"]["clicks"], 56)
        with self.assertRaises(PermissionDenied):  # another project's source: never says which part was wrong
            create_report_document(project=other_project, actor=self.other, request_key="gsc-widget-2",
                                   template="custom", title="Search", sources=sources)


class RankOverviewWidgetTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("rank-widget@example.com", password="test-password")
        self.other = users.create_user("rank-widget-other@example.com", password="test-password")
        for user in (self.owner, self.other):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.project = create_project(organization=create_organization(user=self.owner, name="Rank widget org"),
                                      user=self.owner, name="Rank widget site",
                                      canonical_origin="https://rankwidget.example")
        self.other_project = create_project(organization=create_organization(user=self.other, name="Other rank org"),
                                            user=self.other, name="Other rank site",
                                            canonical_origin="https://otherrank.example")
        self.jobs = 0

    def observe(self, project, user, text, period, position):
        item = TrackedKeyword.objects.filter(project=project, keyword=text).first() or TrackedKeyword.objects.create(
            project=project, keyword=text, location_code=2840, language_code="en", device="mobile", tags=[],
            created_by=user)
        self.jobs += 1
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="rank_widget_fixture", method_version="fixture",
                                    input_snapshot={"query": text}, idempotency_key=f"rank-widget-{self.jobs}")
        landing = f"{project.canonical_origin}/{item.pk}" if position else ""
        return RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=datetime(period.year, period.month, period.day, 6, tzinfo=dt_timezone.utc),
            origin=project.canonical_origin, position=position, rank_absolute=position, landing_url=landing,
            own_results=[{"rank_group": position, "rank_absolute": position, "url": landing}] if position else [],
            ai_overview="absent")

    def test_widget_freezes_positions_movement_and_unavailable_models_with_reasons(self):
        self.observe(self.project, self.owner, "shoes", date(2026, 11, 2), 6)
        self.observe(self.project, self.owner, "shoes", date(2026, 11, 9), 2)
        self.observe(self.project, self.owner, "boots", date(2026, 11, 9), None)
        TrackedKeyword.objects.create(project=self.project, keyword="socks", location_code=2840, language_code="en",
                                      device="mobile", tags=[], created_by=self.owner)
        self.observe(self.other_project, self.other, "shoes", date(2026, 11, 16), 1)  # never counted for this project
        widget = build_widget(self.project, "rank_overview", self.project.pk)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual(widget["method"], f"{WIDGETS_METHOD}/rank_overview/rank-metrics-v1")
        self.assertEqual((widget["as_of"], source_id_of(widget)), ("2026-11-09", self.project.pk))
        self.assertIn("not_traffic", widget["evidence_label"])
        self.assertTrue(widget["limitations"])
        data = widget["data"]
        self.assertEqual((data["keywords_total"], data["keywords_observed"], data["keywords_not_yet_observed"]), (3, 2, 1))
        self.assertEqual(data["average_position"], {"value": "2.00", "keywords_in_top_10": 1, "keywords_not_in_top_10": 1})
        self.assertEqual((data["buckets"]["1-3"], data["buckets"]["11-20"]), (1, None))  # beyond depth: not collected
        self.assertEqual((data["movement"]["improved"], data["movement"]["no_baseline"]), (1, 1))
        # No CTR table and no competitors here: absent with the reason, never 0 or 100 %.
        self.assertEqual((data["visibility"]["value_pct"], data["visibility"]["reason"]), (None, "ctr_table_missing"))
        self.assertEqual((data["share_of_voice"]["domains"], data["share_of_voice"]["reason"]), ([], "ctr_table_missing"))
        self.assertNotIn("otherrank", str(widget))

    def test_other_or_malformed_sources_and_projects_without_samples_are_rejected_and_a_document_freezes_it(self):
        with self.assertRaises(ValidationError):  # tracked keyword but no stored observation yet
            build_widget(self.project, "rank_overview", self.project.pk)
        self.observe(self.project, self.owner, "shoes", date(2026, 11, 9), 3)
        for source_id in (self.other_project.pk, 0, True, str(self.project.pk), None):
            with self.assertRaises(ValidationError, msg=source_id):
                build_widget(self.project, "rank_overview", source_id)
        sources = [{"kind": "rank_overview", "source_id": self.project.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="rank-widget-1",
                                                   template="custom", title="Ranks", sources=sources)
        self.assertTrue(created)
        self.assertEqual(document.widgets[0]["data"]["average_position"]["value"], "3.00")
        self.observe(self.project, self.owner, "shoes", date(2026, 11, 16), 1)  # later samples never change the document
        self.assertEqual(document.widgets[0]["as_of"], "2026-11-09")
        with self.assertRaises(PermissionDenied):  # this project's id is not a source for another project
            create_report_document(project=self.other_project, actor=self.other, request_key="rank-widget-2",
                                   template="custom", title="Ranks", sources=sources)


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class AIVisibilityWidgetTests(TransactionTestCase):
    fixture_project = collection_fixtures.VisibilityCollectionTests.fixture_project
    queue = collection_fixtures.VisibilityCollectionTests.queue
    execute = collection_fixtures.VisibilityCollectionTests.execute
    sample = entity_fixtures.VisibilityEntityTests.sample
    review = entity_fixtures.VisibilityEntityTests.review

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        entity_fixtures.fixture(self)

    def test_widget_freezes_rates_with_denominators_unavailable_citations_and_no_sample_ids(self):
        with self.assertRaises(ValidationError):  # a reviewed prompt set with no stored sample yet
            build_widget(self.project, "ai_visibility", self.prompt_set.pk)
        self.review(self.sample("Synthetic Brand.", "widget-us"))
        both = self.sample("Synthetic Brand or competitor.example.invalid are options", "widget-both")
        self.review(both)
        self.sample("An answer nobody evaluated yet.", "widget-unreviewed")
        widget = build_widget(self.project, "ai_visibility", self.prompt_set.pk)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual(widget["method"], f"{WIDGETS_METHOD}/ai_visibility/visibility-entities-v1")
        self.assertIn("not_consumer_visibility", widget["evidence_label"])
        self.assertEqual(source_id_of(widget), self.prompt_set.pk)
        self.assertEqual((widget["source"]["revision"], widget["source"]["label"]),
                         (self.prompt_set.revision, self.prompt_set.label))
        self.assertEqual(widget["as_of"], JobRun.objects.get(pk=both.pk).created_at.date().isoformat())
        data = widget["data"]
        self.assertEqual((data["surface"], data["mode"], data["has_more"], data["groups_total"]),
                         ("openai_responses_text", "text_only_no_tools", False, 2))
        reviewed = next(group for group in data["groups"] if group["eligible_samples"] == 2)
        self.assertEqual((reviewed["samples"], reviewed["repeated"], reviewed["exclusions"]), (2, False, {}))
        self.assertEqual({key: reviewed["mention_rate"][key] for key in ("numerator", "denominator", "percent")},
                         {"numerator": 2, "denominator": 2, "percent": "100.00"})
        self.assertEqual(reviewed["competitor_mention_rates"]["competitor.example.invalid"]["numerator"], 1)
        # No web search: the citation rate is unavailable with its reason, never 0%.
        self.assertEqual((reviewed["citation_rate"]["numerator"], reviewed["citation_rate"]["percent"],
                          reviewed["citation_rate"]["reason"]), (None, None, "no_citation_capable_samples"))
        neutral, branded = reviewed["share_of_voice"]["neutral"], reviewed["share_of_voice"]["branded"]
        self.assertEqual((neutral["available"], neutral["eligible_samples"], neutral["mention_total"]), (True, 2, 3))
        self.assertEqual((branded["available"], branded["reason"], branded["split"]), (False, "no_eligible_samples", None))
        unreviewed = next(group for group in data["groups"] if group["eligible_samples"] == 0)
        self.assertEqual((unreviewed["samples"], unreviewed["exclusions"], unreviewed["mention_rate"]["percent"]),
                         (1, {"unevaluated": 1}, None))  # no eligible sample: absent, never 0%
        for group in data["groups"]:  # sample ids, accounts and entity digests are never frozen
            self.assertFalse({"sample_ids", "eligible_sample_ids", "account_id", "entity_context_sha256"} & set(group))
        self.assertNotIn("Synthetic Brand.", str(widget))  # answers are never copied

    def test_foreign_or_malformed_sources_are_rejected_groups_are_bounded_and_a_document_freezes_it(self):
        self.review(self.sample("Synthetic Brand.", "widget-doc"))
        foreign = review_prompt_set(project=self.foreign_project, actor=self.other, **{**self.data,
            "prompts": [{**row, "intent_review_id": self.foreign_mapping.pk} for row in self.prompts]})
        for source_id in (foreign.pk, 0, True, str(self.prompt_set.pk), None):
            with self.assertRaises(ValidationError, msg=source_id):
                build_widget(self.project, "ai_visibility", source_id)
        sources = [{"kind": "ai_visibility", "source_id": self.prompt_set.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="ai-widget-1",
                                                   template="custom", title="AI visibility", sources=sources)
        self.assertTrue(created)
        frozen = document.widgets[0]
        self.assertEqual(frozen["data"]["groups"][0]["mention_rate"]["numerator"], 1)
        self.review(self.sample("Synthetic Brand again.", "widget-later"))  # later samples never change the document
        document.refresh_from_db()
        self.assertEqual(document.widgets[0], frozen)
        with self.assertRaises(PermissionDenied):  # another project's prompt set is not a source here
            create_report_document(project=self.foreign_project, actor=self.other, request_key="ai-widget-2",
                                   template="custom", title="AI visibility",
                                   sources=[{"kind": "ai_visibility", "source_id": self.prompt_set.pk}])
        rates = {"surface": "s", "mode": "m", "scope": "x", "has_more": True,
                 "groups": [{"requested_model": "m", "model_revision": "r", "returned_model": "m", "repeat_policy": {"x": 1},
                             "sample_ids": [1], "eligible_sample_ids": [], "statuses": {}, "exclusions": {}, "prompt_mix": {},
                             "mention_rate": {}, "neutral_branded_rates": {}, "competitor_mention_rates": {},
                             "citation_rate": {}, "share_of_voice": {}}] * (MAX_AI_GROUPS + 2)}
        stub = type("PromptSet", (), {"pk": 7, "set_id": "set", "revision": 1, "label": "L" * (MAX_LABEL_CHARS + 50)})
        bounded = ai_visibility_widget(stub, rates, None)
        self.assertEqual((len(bounded["data"]["groups"]), bounded["data"]["groups_total"], bounded["as_of"]),
                         (MAX_AI_GROUPS, MAX_AI_GROUPS + 2, None))
        self.assertEqual((len(bounded["source"]["label"]), bounded["data"]["groups"][0]["repeated"]), (MAX_LABEL_CHARS, True))


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkSampleWidgetTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp_profiles = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job
    payload = compare_fixtures.BacklinkCompareApiTests.payload
    snapshot = compare_fixtures.BacklinkCompareApiTests.snapshot

    def setUp(self):
        self.setUp_profiles()

    def test_widget_freezes_counts_only_with_provider_labels_and_no_urls_or_anchor_text(self):
        job = self.snapshot("backlink-widget-01", "https://a.example.org/p", "https://a.example.org/q",
                            "https://b.example.org/p", paths={"https://a.example.org/p": "/blog/post"})
        widget = build_widget(self.project, "backlink_sample", job.pk)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual(widget["method"], f"{WIDGETS_METHOD}/backlink_sample/dataforseo-backlink-host-sample-v1")
        self.assertEqual((source_id_of(widget), widget["source"]["scope"], widget["source"]["hostname"]),
                         (job.pk, "project", "traffic.example.com"))
        self.assertEqual(widget["as_of"], JobRun.objects.get(pk=job.pk).output["collected_at"][:10])
        self.assertIn("not_complete_profile", widget["evidence_label"])
        self.assertTrue(widget["limitations"])
        data = widget["data"]
        self.assertEqual((data["retained_rows"], data["referring_hosts_total"], data["link_kinds"]), (3, 2, {"anchor": 3}))
        self.assertEqual(data["top_referring_hosts"], [{"hostname": "a.example.org", "retained_rows": 2},
                                                       {"hostname": "b.example.org", "retained_rows": 1}])
        self.assertEqual(data["provider_flags"], {"is_new": 3, "is_lost": 0, "is_broken": 0})
        self.assertEqual(data["provider_dofollow"], {"dofollow": 3, "nofollow": 0, "not_reported": 0})
        self.assertEqual((data["provider_reported_total"], data["has_more"], data["scope_applied"], data["rows_outside_scope"]),
                         (3, False, False, 0))
        self.assertNotIn("https://a.example.org", str(widget))  # page URLs and anchor text are never frozen
        self.assertNotIn("Guide", str(widget))

    def test_scope_foreign_and_malformed_sources_and_a_document_freeze(self):
        paths = {"https://a.example.org/p": "/blog/post", "https://b.example.org/p": "/pricing"}
        job = self.snapshot("backlink-widget-02", "https://a.example.org/p", "https://b.example.org/p", paths=paths)
        ProjectConfiguration.objects.update_or_create(project=self.project,
                                                      defaults={"scope_mode": "path", "scope_path": "/blog"})
        data = build_widget(self.project, "backlink_sample", job.pk)["data"]
        self.assertEqual((data["retained_rows"], data["scope_applied"], data["rows_outside_scope"]), (1, True, 1))
        self.assertEqual(data["provider_reported_total"], 2)  # provider totals stay property-wide
        ProjectConfiguration.objects.filter(project=self.project).update(scope_mode="domain", scope_path="")
        other = get_user_model().objects.create_user("backlink-widget-other@example.com", password="test-password")
        EmailAddress.objects.create(user=other, email=other.email, verified=True, primary=True)
        foreign_project = create_project(organization=create_organization(user=other, name="Other backlink widget org"),
                                         user=other, name="Other", canonical_origin="https://other-links.example.com")
        for source_id in (999999, 0, True, str(job.pk), None):
            with self.assertRaises(ValidationError, msg=source_id):
                build_widget(self.project, "backlink_sample", source_id)
        with self.assertRaises(ValidationError):  # another project's snapshot id is not a source here
            build_widget(foreign_project, "backlink_sample", job.pk)
        sources = [{"kind": "backlink_sample", "source_id": job.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="backlink-widget-1",
                                                   template="custom", title="Backlinks", sources=sources)
        self.assertTrue(created)
        frozen = document.widgets[0]
        self.assertEqual(frozen["data"]["retained_rows"], 2)
        JobRun.objects.filter(pk=job.pk).update(output={})  # a later change never alters the frozen document
        document.refresh_from_db()
        self.assertEqual(document.widgets[0], frozen)
        with self.assertRaises(ValidationError):  # an emptied or non-succeeded snapshot is no longer a source
            build_widget(self.project, "backlink_sample", job.pk)
        with self.assertRaises(PermissionDenied):
            create_report_document(project=foreign_project, actor=other, request_key="backlink-widget-2",
                                   template="custom", title="Backlinks", sources=sources)


class CrawlChangesWidgetTests(TransactionTestCase):
    setUp = pages_fixtures.CrawlPagesCompareApiTests.setUp
    crawl = pages_fixtures.CrawlPagesCompareApiTests.crawl

    def test_widget_freezes_change_counts_only_and_a_document_keeps_it(self):
        now = timezone.now()
        first = self.crawl(self.project, ["/", "/old", "/kept"], at=now - timedelta(days=2))
        second = self.crawl(self.project, ["/", "/kept", "/added", "/added-too"], at=now - timedelta(days=1))
        widget = build_widget(self.project, "crawl_changes", second.pk)
        self.assertEqual(set(widget), WIDGET_KEYS)
        self.assertEqual(widget["method"], f"{WIDGETS_METHOD}/crawl_changes/crawl-pages-compare-v1")
        self.assertEqual((source_id_of(widget), widget["source"]["base_crawl_run_id"]), (second.pk, first.pk))
        self.assertEqual(widget["as_of"], second.completed_at.date().isoformat())
        self.assertIn("not_ranking_proof", widget["evidence_label"])
        self.assertTrue(widget["limitations"])
        data = widget["data"]
        self.assertEqual((data["counts"]["new"], data["counts"]["lost"], data["counts"]["unchanged"]), (2, 1, 2))
        self.assertTrue(data["seeds_match"])
        self.assertEqual((data["target"]["crawl_run_id"], data["base"]["crawl_run_id"], data["base"]["coverage_state"]),
                         (second.pk, first.pk, "complete_for_crawl_scope"))
        self.assertNotIn("pages.example.com", str(widget))  # counts only: no crawled URL is frozen
        self.assertNotIn("/old", str(widget))
        sources = [{"kind": "crawl_changes", "source_id": second.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="crawl-widget-1",
                                                   template="custom", title="Crawl changes", sources=sources)
        self.assertTrue(created)
        frozen = document.widgets[0]
        self.assertEqual(frozen, widget)
        CrawlPageSnapshot.objects.filter(crawl_run=second).update(status_code=404)  # a later change never alters the document
        self.assertEqual(build_widget(self.project, "crawl_changes", second.pk)["data"]["counts"]["new"], 0)
        document.refresh_from_db()
        self.assertEqual(document.widgets[0], frozen)

    def test_foreign_cancelled_first_and_malformed_crawls_are_refused(self):
        now = timezone.now()
        first = self.crawl(self.project, ["/"], at=now - timedelta(days=2))
        second = self.crawl(self.project, ["/", "/a"], at=now - timedelta(days=1))
        cancelled = self.crawl(self.project, ["/"], status=JobStatus.CANCELLED)
        other = get_user_model().objects.create_user("crawl-widget-other@example.com", password="test-password")
        EmailAddress.objects.create(user=other, email=other.email, verified=True, primary=True)
        foreign_project = create_project(organization=create_organization(user=other, name="Other crawl widget org"),
                                         user=other, name="Other", canonical_origin="https://other-crawl.example.com")
        foreign = self.crawl(foreign_project, ["/"], actor=other)
        for source_id in (999999, 0, True, str(second.pk), None, first.pk, cancelled.pk, foreign.pk):
            with self.assertRaises(ValidationError, msg=source_id):  # first.pk has no earlier crawl to compare with
                build_widget(self.project, "crawl_changes", source_id)
        sources = [{"kind": "crawl_changes", "source_id": second.pk}]
        with self.assertRaises(PermissionDenied):
            create_report_document(project=foreign_project, actor=other, request_key="crawl-widget-2",
                                   template="custom", title="Crawl changes", sources=sources)
