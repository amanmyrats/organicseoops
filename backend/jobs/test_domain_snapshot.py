from datetime import timedelta
from decimal import Decimal
import json
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from providers.services import _provider_cipher
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project, update_project_configuration
from . import backlink_index, domain_snapshot
from . import test_traffic_estimate as traffic_fixtures
from .models import JobRun, JobStatus, UsageReservation
from .traffic_estimate import HANDLER as TRAFFIC, parse_estimate, queue_estimate

RIVAL = "https://rival.example.com"
ORIGIN = "https://traffic.example.com"


def backlink_output(**changes):
    rows = [{"referring_host": "a.example", "provider_dofollow": True, "provider_is_new": True, "provider_is_lost": False,
             "provider_is_broken": False, "url_to": ORIGIN + "/"},
            {"referring_host": "b.example", "provider_dofollow": False, "provider_is_new": False, "provider_is_lost": True,
             "provider_is_broken": False, "url_to": ORIGIN + "/"},
            {"referring_host": "c.example", "provider_dofollow": None, "provider_is_new": None, "provider_is_lost": None,
             "provider_is_broken": True, "url_to": ORIGIN + "/"}]
    return {"method": backlink_index.METHOD, "provider": "dataforseo", "collected_at": "2026-11-01T10:00:00+00:00",
            "target_scope": "selected_hostname_http_https_default_ports_no_subdomains", "coverage": "first20_index_records",
            "provider_reported_total": 1200, "provider_rows_returned": 3, "has_more": True, "rows": rows,
            "referring_hosts": [{"hostname": row["referring_host"], "retained_rows": 1} for row in rows],
            "status_meaning": "provider_reported", "absence_meaning": "absence_from_sample_never_proves_unlinked_or_lost",
            "definition_reference": backlink_index.DEFINITION, **changes}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class DomainSnapshotTests(TransactionTestCase):
    def setUp(self):
        self.owner = self.user("snapshot-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Snapshot org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Snapshot project",
                                      canonical_origin=ORIGIN)
        self.config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:" + _provider_cipher().encrypt(json.dumps(["login", "secret"]).encode()).decode(),
            locations={"2840": "United States"}, languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.002"),
            monthly_exposure_usd=Decimal("5"), reviewed_until=timezone.now() + timedelta(days=10),
            keyword_locations={"2840": "United States", "2276": "Germany"},
            keyword_languages={"en": "English", "de": "German"},
            traffic_enabled=True, traffic_estimated_cost_usd=Decimal("0.02"),
            traffic_reviewed_until=timezone.now() + timedelta(days=10), traffic_review_reference="P3A12-traffic-review",
            backlink_enabled=True, backlink_estimated_cost_usd=Decimal("0.02"),
            backlink_reviewed_until=timezone.now() + timedelta(days=10), backlink_review_reference="P3A12-backlink-review")
        self.configuration = update_project_configuration(project=self.project, user=self.owner, expected_revision=0,
                                                          changes={"competitor_origins": [RIVAL]})
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/domain-snapshot/"
        self.keys = 0

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def estimate(self, origin=ORIGIN, scope="project", *, location=2840, language="en", count=72):
        """A succeeded stored estimate made through the real queue so its source proof is genuine."""
        self.keys += 1
        data = {"scope": scope, "origin": origin, "location_code": location, "language_code": language,
                "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.estimate_organic_traffic_task.apply_async"):
            job = queue_estimate(project=self.project, actor=self.owner, data=data, revision=self.config.revision,
                                 request_key=f"snapshot-estimate-{self.keys}")
        host = origin.removeprefix("https://")
        organic = {**traffic_fixtures.payload()["tasks"][0]["result"][0]["items"][0]["metrics"]["organic"], "count": count}
        output = parse_estimate(traffic_fixtures.payload(host, metrics=organic, location=location, language=language),
                                data, job.config_snapshot["target_source"])
        self.succeed(job, output)
        return job

    def succeed(self, job, output):
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED, output=output)
        UsageReservation.objects.filter(job=job).update(
            state=UsageReservation.State.SETTLED, settled_at=timezone.now(), actual_units=1)  # frees the active-job slot

    def backlinks(self, origin=ORIGIN, scope="project", **changes):
        self.keys += 1
        data = {"scope": scope, "origin": origin, "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = backlink_index.queue_snapshot(project=self.project, actor=self.owner, data=data,
                                                revision=self.config.revision, request_key=f"snapshot-backlink-{self.keys}")
        self.succeed(job, backlink_output(**changes))
        return job

    def snapshot(self, client=None, *, origin=ORIGIN, scope="project", location=2840, language="en", project=None):
        project = project or self.project
        url = f"/api/organizations/{project.organization_id}/projects/{project.pk}/domain-snapshot/"
        return (client or self.client_for(self.owner)).get(url, {"scope": scope, "origin": origin, "location_code": location,
                                                                 "language_code": language})

    def test_blocks_come_from_the_newest_stored_job_of_this_host_and_market(self):
        self.estimate(count=10)
        newest = self.estimate(count=72)
        self.estimate(location=2276, language="de", count=5)
        job = self.backlinks()
        body = self.snapshot().json()
        organic = body["organic"]
        self.assertEqual((body["method"], body["target"]["hostname"], body["device"]), ("domain-snapshot-v1", "traffic.example.com", None))
        self.assertEqual((organic["state"], organic["job_id"], organic["ranking_keyword_count"]), ("available", newest.pk, 72))
        self.assertEqual((organic["label"], organic["device"], organic["market"]["location_label"]), ("provider_estimate", None, "United States"))
        self.assertEqual(organic["estimated_monthly_organic_traffic"], "1234.5")
        self.assertEqual(organic["position_distribution"]["pos_4_10"], 20)
        self.assertEqual(organic["position_summary"], {"top_3": 11, "top_10": 31})
        self.assertIn("not_actual_visits", organic["estimate_meaning"])
        self.assertEqual(self.snapshot(location=2276, language="de").json()["organic"]["ranking_keyword_count"], 5)
        links = body["backlinks"]
        self.assertEqual((links["state"], links["job_id"], links["market"], links["device"]), ("available", job.pk, None, None))
        self.assertEqual((links["provider_reported_total"], links["sample_rows"], links["sample_referring_hosts"]), (1200, 3, 3))
        self.assertEqual((links["sample_dofollow"], links["sample_nofollow"], links["sample_dofollow_unknown"]), (1, 1, 1))
        self.assertEqual((links["sample_new"], links["sample_lost"], links["sample_broken"], links["has_more"]), (1, 1, 1, True))
        self.assertEqual(body["intent"], {"state": "unavailable", "reason": "no_stored_per_domain_intent_source"})
        self.assertEqual(body["crawl"], {"state": "unavailable", "reason": "no_scored_crawl_yet"})

    def test_missing_evidence_is_unavailable_with_a_reason_never_zero(self):
        self.estimate()
        body = self.snapshot(location=2276, language="de").json()  # a market without a stored estimate
        self.assertEqual((body["organic"]["state"], body["organic"]["reason"]), ("unavailable", "no_stored_estimate_for_this_market"))
        self.assertNotIn("ranking_keyword_count", body["organic"])
        self.assertEqual(body["backlinks"]["reason"], "no_stored_backlink_sample")
        job = self.estimate(location=2276, language="de")
        JobRun.objects.filter(pk=job.pk).update(output={"estimate": None, "collected_at": "2026-11-01T10:00:00+00:00"})
        after = self.snapshot(location=2276, language="de").json()["organic"]
        self.assertEqual((after["state"], after["reason"]), ("unavailable", "provider_returned_no_estimate"))
        self.assertNotIn("ranking_keyword_count", after)

    def test_another_projects_jobs_for_the_same_host_are_never_read(self):
        stranger = self.user("snapshot-stranger@example.com")
        foreign = create_project(organization=create_organization(user=stranger, name="Foreign org"), user=stranger,
                                 name="Foreign", canonical_origin="https://foreign.example.com")
        for handler, snapshot in ((TRAFFIC, {"scope": "project", "origin": ORIGIN, "location_code": 2840, "language_code": "en"}),
                                  (backlink_index.HANDLER, {"scope": "project", "origin": ORIGIN})):
            job = JobRun.objects.create(organization=foreign.organization, project=foreign, actor=stranger,
                                        handler="rank_metrics_fixture", input_snapshot=snapshot, method_version="fixture")
            for status in (JobStatus.RUNNING, JobStatus.SUCCEEDED):
                job.status = status
                job.save(update_fields=["status"])
            JobRun.objects.filter(pk=job.pk).update(handler=handler, output={"estimate": {"ranking_keyword_count": 999}, **backlink_output()})
        body = self.snapshot().json()
        self.assertEqual(body["organic"]["reason"], "no_stored_estimate_for_this_market")
        self.assertEqual(body["backlinks"]["reason"], "no_stored_backlink_sample")
        self.assertEqual(self.snapshot(client=self.client_for(stranger), project=self.project).status_code, 404)

    def test_roles_and_targets_are_enforced(self):
        self.estimate()
        viewer = self.user("snapshot-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        self.assertEqual(self.snapshot(self.client_for(viewer)).status_code, 200)
        self.assertEqual(self.client_for(viewer).get(self.url).status_code, 200)
        self.assertEqual(Client().get(self.url).status_code, 404)  # anonymous: the project is not visible
        owner = self.client_for(self.owner)
        listing = owner.get(self.url).json()
        self.assertEqual([row["hostname"] for row in listing["targets"]], ["traffic.example.com", "rival.example.com"])
        self.assertEqual(listing["markets"], [{"location_code": 2840, "language_code": "en", "location_label": "United States",
                                              "language_label": "English"}])
        for bad in ({"origin": "https://free-typed.example.com"}, {"scope": "competitor"},  # not a configured host / wrong scope
                    {"origin": "https://www.traffic.example.com"}):
            self.assertEqual(self.snapshot(owner, **bad).status_code, 404, bad)
        for query in ({"scope": "project"}, {"scope": "project", "origin": ORIGIN, "location_code": "x", "language_code": "en"},
                      {"scope": "project", "origin": ORIGIN, "location_code": "2840", "language_code": "EN-us-x"},
                      {"scope": "other", "origin": ORIGIN, "location_code": "2840", "language_code": "en"}):
            self.assertEqual(owner.get(self.url, query).status_code, 400, query)
        self.assertEqual(owner.post(self.url, {}).status_code, 405)

    def test_competitor_evidence_stops_when_the_competitor_is_removed_or_changed(self):
        self.estimate(RIVAL, "competitor")
        self.backlinks(RIVAL, "competitor")
        body = self.snapshot(origin=RIVAL, scope="competitor").json()
        self.assertEqual((body["organic"]["state"], body["backlinks"]["state"]), ("available", "available"))
        self.assertEqual(body["crawl"], {"state": "unavailable", "reason": "competitors_are_not_crawled"})
        update_project_configuration(project=self.project, user=self.owner, expected_revision=1,
                                     changes={"competitor_origins": [RIVAL, "https://second.example.com"]})
        changed = self.snapshot(origin=RIVAL, scope="competitor").json()
        self.assertEqual((changed["organic"]["reason"], changed["backlinks"]["reason"]),
                         ("stored_estimate_source_changed", "stored_backlink_source_changed"))
        self.assertNotIn("ranking_keyword_count", changed["organic"])
        update_project_configuration(project=self.project, user=self.owner, expected_revision=2, changes={"competitor_origins": []})
        removed = self.snapshot(origin=RIVAL, scope="competitor")
        self.assertEqual(removed.status_code, 404)
        self.assertNotIn("organic", removed.json())

    def test_own_crawl_facts_name_the_newest_scored_crawl(self):
        summary = {"snapshot_id": 5, "crawl_run_id": 9, "score": 81, "band": "good", "score_exact": True,
                   "coverage_state": "complete", "pages_evaluated": 40, "crawl_completed_at": "2026-11-02T08:00:00+00:00"}
        with (patch("jobs.domain_snapshot.SiteHealthSnapshot") as model, patch("jobs.domain_snapshot.snapshot_summary", return_value=summary),
              patch("jobs.domain_snapshot.active_suppressions", return_value=[])):
            model.objects.filter.return_value.select_related.return_value.order_by.return_value.first.return_value = SimpleNamespace(
                method_version="site-health-v1")
            block = domain_snapshot.crawl_block(self.project, {"scope": "project"})
        self.assertEqual((block["state"], block["score"], block["pages_evaluated"], block["collected_at"]),
                         ("available", 81, 40, "2026-11-02T08:00:00+00:00"))
        self.assertEqual(block["crawl_scope"], "whole_project_crawl")
