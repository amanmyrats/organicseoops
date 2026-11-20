from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from cryptography.fernet import Fernet
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from .backlink_index import execute_snapshot, parse_snapshot as parse_backlinks, queue_snapshot
from .keyword_discovery import execute_discovery, parse_snapshot as parse_keywords, queue_discovery
from .models import JobRun, JobStatus
from .serp import SerpCapacityError, execute_observation, parse_observation, queue_observation
from .serp_transport import SerpError
from . import test_traffic_estimate as traffic_fixtures

TASK = "10221234-1234-0001-0000-abcdef"
STAMP = "2026-10-20 10:00:00 +00:00"


def envelope(data, result, cost=0.001):
    return {"status_code": 20000, "cost": cost, "tasks": [{"id": TASK, "status_code": 20000, "data": data, "result": [result]}]}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class DataForSEOProfileTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp

    def setUp(self):
        self.setUp_base()
        SerpConfiguration.objects.filter(pk=self.config.pk).update(enabled=True, keyword_enabled=True,
            keyword_estimated_cost_usd=Decimal("0.01"), keyword_reviewed_until=timezone.now() + timedelta(days=10),
            keyword_review_reference="P3A12-keyword-review", backlink_enabled=True, backlink_estimated_cost_usd=Decimal("0.02"),
            backlink_reviewed_until=timezone.now() + timedelta(days=10), backlink_review_reference="P3A12-backlink-review")
        self.config.refresh_from_db()
        self.serp = {"engine": "google", "query": "organic seo audit", "location_code": 2840, "language_code": "en",
            "device": "desktop", "origin": "https://traffic.example.com", "max_cost_usd": "0.002"}
        self.keywords = {"engine": "google", "seed": "seo audit", "location_code": 2840, "language_code": "en",
            "origin": "https://traffic.example.com", "max_cost_usd": "0.01"}
        self.backlinks = {"scope": "project", "origin": "https://traffic.example.com", "max_cost_usd": "0.02",
            "acknowledge_paid_disclosure": True}

    def run_job(self, executor, module, job, response):
        def transport(*args, checkpoint, before_send, **_kwargs):
            checkpoint(); before_send()
            return response
        with patch(f"jobs.{module}", side_effect=transport):
            return executor(job.pk)

    # SERP
    def serp_payload(self, *items):
        return envelope({"location_code": 2840, "language_code": "en", "device": "desktop"},
            {"keyword": "organic seo audit", "location_code": 2840, "language_code": "en", "datetime": STAMP, "items": list(items)})

    def test_serp_records_top10_organic_and_marks_own_origin(self):
        with patch("jobs.tasks.collect_serp_task.apply_async"):
            job = queue_observation(project=self.project, actor=self.owner, data=self.serp, revision=self.config.revision,
                request_key="serp-request-0001")
        payload = self.serp_payload(
            {"type": "featured_snippet"},
            {"type": "organic", "rank_group": 1, "rank_absolute": 2, "url": "https://traffic.example.com/audit"},
            {"type": "organic", "rank_group": 2, "rank_absolute": 3, "url": "https://other.example.org/"},
            {"type": "organic", "rank_group": 11, "rank_absolute": 14, "url": "https://deep.example.org/"})
        self.assertTrue(self.run_job(execute_observation, "serp.collect_serp", job, payload))
        job.refresh_from_db()
        self.assertEqual([row["matches_origin"] for row in job.output["rows"]], [True, False])
        self.assertEqual(job.output["features"], ["featured_snippet", "organic"])
        self.assertEqual(job.output["not_found_means"], "not_observed_in_returned_top10_not_unranked")
        self.assertIsNone(job.output["ai_overview"])  # C03.3: no AI Overview item returned.
        self.assertFalse(hasattr(job, "rank_observation"))  # Not a rank-tracking request key.
        with self.assertRaises(SerpError):
            parse_observation(self.serp_payload({"type": "organic", "rank_group": 1, "rank_absolute": 1, "url": "javascript:x"}), self.serp)

    def test_serp_refuses_operators_and_shares_the_paid_slot(self):
        with self.assertRaises(ValidationError):
            queue_observation(project=self.project, actor=self.owner, data={**self.serp, "query": "site:example.com"},
                revision=self.config.revision, request_key="serp-request-0002")
        with patch("jobs.tasks.collect_serp_task.apply_async"):
            queue_observation(project=self.project, actor=self.owner, data=self.serp, revision=self.config.revision,
                request_key="serp-request-0003")
        with patch("jobs.tasks.discover_external_keywords_task.apply_async"), self.assertRaises(SerpCapacityError):
            queue_discovery(project=self.project, actor=self.owner, data=self.keywords, revision=self.config.revision,
                request_key="keyword-request-0001")

    # Keywords
    def keyword_payload(self, *items):
        return envelope({"location_code": 2840, "language_code": "en", "limit": 20, "include_seed_keyword": False,
            "include_serp_info": False, "include_clickstream_data": False},
            {"se_type": "google", "seed_keyword": "seo audit", "location_code": 2840, "language_code": "en", "offset": 0,
             "total_count": 500, "items_count": len(items), "items": list(items)})

    def test_keywords_keep_provider_estimates_separate_from_ads_competition(self):
        with patch("jobs.tasks.discover_external_keywords_task.apply_async"):
            job = queue_discovery(project=self.project, actor=self.owner, data=self.keywords, revision=self.config.revision,
                request_key="keyword-request-0002")
        item = {"se_type": "google", "keyword": "seo audit tool", "location_code": 2840, "language_code": "en",
            "keyword_info": {"se_type": "google", "search_volume": 880, "cpc": 4.5, "competition": 0.7,
                             "last_updated_time": STAMP, "monthly_searches": [{"year": 2026, "month": 9, "search_volume": 900}]},
            "keyword_properties": {"se_type": "google", "keyword_difficulty": 41}}
        self.assertTrue(self.run_job(execute_discovery, "keyword_discovery.collect_keywords", job, self.keyword_payload(item)))
        job.refresh_from_db()
        row = job.output["rows"][0]
        self.assertEqual((row["search_volume"], row["keyword_difficulty"], row["ads_competition"]), (880, 41, "0.7"))
        self.assertTrue(job.output["has_more"])
        self.assertIn("not_project_clicks", job.output["volume_meaning"])
        with self.assertRaises(SerpError):
            parse_keywords(self.keyword_payload({**item, "location_code": 2276}), self.keywords)

    # Backlinks
    def backlink_payload(self, *items, total=None):
        return envelope({"target": "traffic.example.com", "mode": "as_is", "limit": 20, "offset": 0, "backlinks_status_type": "all",
            "include_subdomains": False, "exclude_internal_backlinks": True, "rank_scale": "one_thousand", "order_by": ["last_seen,desc"]},
            {"target": "traffic.example.com", "mode": "as_is", "total_count": total if total is not None else len(items),
             "items_count": len(items), "items": list(items)})

    def link(self, source="https://blog.example.org/post", **changes):
        return {"type": "backlink", "url_from": source, "url_to": "https://traffic.example.com/guide", "item_type": "anchor",
            "anchor": "Guide", "first_seen": STAMP, "last_seen": STAMP, "is_lost": False, "dofollow": True, **changes}

    def test_backlinks_retain_bounded_sample_and_never_infer_loss(self):
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=self.project, actor=self.owner, data=self.backlinks, revision=self.config.revision,
                request_key="backlink-request-0001")
        payload = self.backlink_payload(self.link(), self.link("https://traffic.example.com/internal"),
            self.link("https://cdn.example.net/x?token=secret"), total=900)
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job, payload))
        job.refresh_from_db()
        output = job.output
        self.assertEqual([row["referring_host"] for row in output["rows"]], ["blog.example.org"])
        self.assertEqual(output["excluded_records"], {"internal_or_parent_host": 1, "unsupported_or_sensitive_url": 1})
        self.assertTrue(output["has_more"])
        self.assertEqual(output["absence_meaning"], "absence_from_sample_never_proves_unlinked_or_lost")
        with self.assertRaises(SerpError):
            parse_backlinks(self.backlink_payload(self.link(item_type="anchor", first_seen=STAMP, last_seen="2025-01-01 00:00:00 +00:00",
                prev_seen="2026-10-01 00:00:00 +00:00")), job.config_snapshot["target_source"])

    def test_backlinks_refuse_www_hosts_and_unconfigured_competitors(self):
        for data in ({**self.backlinks, "origin": "https://www.traffic.example.com"},
                     {**self.backlinks, "scope": "competitor", "origin": "https://rival.example.org"}):
            with self.subTest(data=data["origin"]), self.assertRaises((ValidationError, PermissionDenied)):
                queue_snapshot(project=self.project, actor=self.owner, data=data, revision=self.config.revision,
                    request_key="backlink-request-0002")
        self.assertFalse(JobRun.objects.filter(handler="collect_backlink_index").exists())

    def test_unknown_cost_after_send_disables_only_the_attempted_capability(self):
        with patch("jobs.tasks.discover_external_keywords_task.apply_async"):
            job = queue_discovery(project=self.project, actor=self.owner, data=self.keywords, revision=self.config.revision,
                request_key="keyword-request-0003")
        def transport(*args, checkpoint, before_send, **_kwargs):
            checkpoint(); before_send(); raise SerpError("request_outcome_unknown")
        with patch("jobs.keyword_discovery.collect_keywords", side_effect=transport):
            self.assertFalse(execute_discovery(job.pk))
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertFalse(config.keyword_enabled)
        self.assertTrue(config.enabled and config.backlink_enabled and config.traffic_enabled)
        self.assertEqual(JobRun.objects.get(pk=job.pk).status, JobStatus.FAILED)

    # P11-04b: optional exact index provenance for independent human reports
    def stored_snapshot(self):
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=self.project, actor=self.owner, data=self.backlinks, revision=self.config.revision,
                request_key="backlink-request-0009")
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job, self.backlink_payload(self.link())))
        return job

    def test_index_candidates_and_exact_reference_binding(self):
        from .authority_link_index import index_candidates, require_index_reference, validate_reference
        job = self.stored_snapshot()
        targets = [{"origin": "https://traffic.example.com", "requested_url": "https://traffic.example.com/guide"}]
        candidates = index_candidates(project=self.project, targets=targets)
        self.assertEqual(len(candidates), 1)
        reference = candidates[0]["reference"]
        self.assertEqual((reference["job_id"], reference["row_index"]), (job.pk, 0))
        intake = {"origin": "https://traffic.example.com", "source_url": "https://blog.example.org/post",
            "target_url": "https://traffic.example.com/guide", "index_source": reference}
        require_index_reference(project=self.project, actor=self.owner, intake=intake)
        for changes in ({"source_url": "https://blog.example.org/other"}, {"index_source": {**reference, "row_sha256": "0" * 64}},
                        {"index_source": {**reference, "collected_at": "2020-01-01T00:00:00+00:00"}}):
            with self.subTest(changes=list(changes)), self.assertRaises(ValidationError):
                require_index_reference(project=self.project, actor=self.owner, intake={**intake, **changes})
        with self.assertRaises(ValidationError):
            validate_reference({**reference, "collected_at": "2026-01-01T00:00:00"})  # naive date
        self.assertEqual(index_candidates(project=self.project, targets=[]), [])

    def test_index_reference_is_withdrawn_when_the_snapshot_source_is_no_longer_current(self):
        from .authority_link_index import index_candidates
        self.stored_snapshot()
        targets = [{"origin": "https://traffic.example.com", "requested_url": "https://traffic.example.com/guide"}]
        from tenancy.models import Project
        Project.objects.filter(pk=self.project.pk).update(canonical_origin="https://moved.example.com")
        self.project.refresh_from_db()
        self.assertEqual(index_candidates(project=self.project, targets=targets), [])
