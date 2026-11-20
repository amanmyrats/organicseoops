from datetime import date, datetime, timedelta, timezone as dt_timezone

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project

from .competitor_candidates import MAX_AGE_DAYS, cooccurrence
from .models import JobRun, RankObservation, TrackedKeyword

NOW = datetime(2026, 11, 17, 12, tzinfo=dt_timezone.utc)


def entry(keyword_id, sites, days_ago=1):
    return {"keyword_id": keyword_id, "keyword": f"keyword {keyword_id}", "observed_at": NOW - timedelta(days=days_ago),
            "competitors": [{"rank_group": rank, "rank_absolute": rank, "url": f"https://{site}/", "domain": site}
                            for rank, site in enumerate(sites, start=1)]}


def run(entries, **extra):
    return cooccurrence(entries, tracked=extra.pop("tracked", len(entries)), own_sites=extra.pop("own", set()),
                        configured_sites=extra.pop("configured", set()), now=NOW)


class CompetitorCandidateComputeTests(SimpleTestCase):
    def test_sites_need_two_keywords_and_three_sampled_keywords_and_never_include_ours_or_configured(self):
        entries = [entry(1, ["a.example", "mine.example", "cfg.example"]), entry(2, ["www.a.example", "b.example"]),
                   entry(3, ["a.example", "mine.example", "b.example"])]
        data = run(entries, own={"mine.example"}, configured={"cfg.example"})
        self.assertEqual((data["method"], data["reason"], data["keywords_sampled"], data["excluded_as_own"],
                          data["excluded_already_configured"]), ("serp-competitor-cooccurrence-v1", None, 3, 1, 1))
        # `www.` is the same site; the best rank per keyword counts once: a = 1, 1, 1 → 3 keywords; b = 2, 3 → 2.
        self.assertEqual([(row["domain"], row["keywords_present"], row["presence_pct"], row["best_rank_group"],
                           row["average_rank_group"]) for row in data["candidates"]],
                         [("a.example", 3, "100.0", 1, "1.0"), ("b.example", 2, "66.7", 2, "2.5")])
        self.assertEqual(data["candidates"][1]["example_keywords"], [
            {"keyword_id": 2, "keyword": "keyword 2", "rank_group": 2},
            {"keyword_id": 3, "keyword": "keyword 3", "rank_group": 3}])
        # Fewer than three sampled keywords: nothing is proposed, with the reason, never an empty "all clear".
        few = run(entries[:2], own={"mine.example"})
        self.assertEqual((few["candidates"], few["reason"], few["keywords_sampled"]), ([], "too_few_sampled_keywords", 2))
        none = run([], tracked=4)
        self.assertEqual((none["reason"], none["keywords_without_sample"]), ("no_recent_samples", 4))
        single = run([entry(1, ["a.example"]), entry(2, ["b.example"]), entry(3, ["c.example"])])
        self.assertEqual((single["candidates"], single["reason"]), ([], "no_site_in_two_keywords"))

    def test_stale_samples_and_malformed_provider_rows_are_left_out_and_counted(self):
        stale = entry(9, ["a.example", "b.example"], days_ago=MAX_AGE_DAYS + 1)
        bad = {"keyword_id": 3, "keyword": "keyword 3", "observed_at": NOW, "competitors": [
            {"rank_group": 1, "url": "https://a.example/", "domain": "a.example"},
            {"rank_group": 0, "url": "https://x.example/", "domain": "x.example"},
            {"rank_group": 11, "domain": "x.example"}, {"rank_group": True, "domain": "x.example"},
            {"rank_group": 2, "domain": "bad domain.example"}, {"rank_group": 3, "domain": "single"},
            {"rank_group": 4, "domain": 7}, "text", {"rank_group": 5, "url": "https://b.example/page"}]}
        data = run([entry(1, ["a.example", "b.example"]), entry(2, ["a.example", "b.example"]), bad, stale], tracked=5)
        self.assertEqual((data["keywords_sampled"], data["keywords_with_stale_sample"], data["keywords_without_sample"],
                          data["invalid_rows"]), (3, 1, 1, 7))
        # The url host stands in for a missing domain; the stale sample never counts.
        self.assertEqual([(row["domain"], row["keywords_present"]) for row in data["candidates"]],
                         [("a.example", 3), ("b.example", 3)])
        self.assertEqual(data["candidates"][0]["keywords_sampled"], 3)

    def test_candidates_are_capped_and_the_total_is_reported(self):
        sites = [f"site{n:02d}.example" for n in range(60)]
        # 12 samples of 10 sites each: every one of the 60 sites is in two keywords' returned top 10.
        data = run([entry(n, sites[(n - 1) // 2 * 10:][:10]) for n in range(1, 13)])
        self.assertEqual((len(data["candidates"]), data["candidates_total"], data["truncated"]), (50, 60, True))


class CompetitorCandidateApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("cand-owner@example.com", password="test-password")
        self.stranger = users.create_user("cand-stranger@example.com", password="test-password")
        for user in (self.owner, self.stranger):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Candidate org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Candidates",
                                      canonical_origin="https://metrics.example.com")
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other candidate org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        self.url = (f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/"
                    "competitor-candidates/")
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def observe(self, project, user, text, rows, days_ago=1, period=date(2026, 11, 9)):
        self.jobs += 1
        item = TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", created_by=user)
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="rank_metrics_fixture", method_version="fixture",
                                    input_snapshot={"query": text}, idempotency_key=f"candidates-{self.jobs}")
        RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=timezone.now() - timedelta(days=days_ago), origin=project.canonical_origin,
            competitors=[{"rank_group": rank, "rank_absolute": rank, "url": f"https://{site}/", "domain": site}
                         for rank, site in rows], ai_overview="absent")
        return item

    def test_viewer_reads_this_projects_co_occurring_sites_and_nothing_is_saved(self):
        ProjectConfiguration.objects.create(project=self.project, competitor_origins=["https://www.configured.example"])
        self.observe(self.project, self.owner, "shoes", [(2, "rival.example"), (3, "configured.example"),
                                                         (4, "once.example"), (5, "metrics.example.com")])
        self.observe(self.project, self.owner, "boots", [(1, "rival.example"), (4, "www.rival.example"),
                                                         (5, "configured.example"), (6, "bad domain")])
        self.observe(self.project, self.owner, "sandals", [(6, "rival.example"), (2, "other.example")])
        self.observe(self.project, self.owner, "caps", [(3, "other.example")])
        self.observe(self.project, self.owner, "hats", [(1, "other.example"), (2, "once.example")], days_ago=120)
        for name in ("a", "b", "c"):  # Another project's samples never count for ours.
            self.observe(self.other, self.stranger, f"x{name}", [(1, "intruder.example")])
        viewer = get_user_model().objects.create_user("cand-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        before = (JobRun.objects.count(), RankObservation.objects.count())

        response = self.client_for(viewer).get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual((data["project_id"], data["method"], data["reason"], data["keywords_tracked"],
                          data["keywords_sampled"], data["keywords_with_stale_sample"], data["invalid_rows"],
                          data["excluded_as_own"], data["excluded_already_configured"]),
                         (self.project.pk, "serp-competitor-cooccurrence-v1", None, 5, 4, 1, 1, 1, 1))
        self.assertEqual([(row["domain"], row["keywords_present"], row["presence_pct"], row["best_rank_group"],
                           row["average_rank_group"], [item["keyword"] for item in row["example_keywords"]])
                          for row in data["candidates"]],
                         [("rival.example", 3, "75.0", 1, "3.0", ["boots", "shoes", "sandals"]),
                          ("other.example", 2, "50.0", 2, "2.5", ["sandals", "caps"])])
        self.assertNotIn(b"intruder.example", response.content)
        self.assertEqual((JobRun.objects.count(), RankObservation.objects.count()), before)

        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        self.assertEqual(self.client_for(viewer).get(self.url, {"x": "1"}).status_code, 400)
        self.assertEqual(self.client_for(viewer).post(self.url).status_code, 405)
        theirs = self.client_for(self.stranger).get(
            f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}/rank-tracking/"
            "competitor-candidates/")
        self.assertEqual([(row["domain"], row["keywords_present"]) for row in theirs.json()["candidates"]],
                         [("intruder.example", 3)])
        self.assertNotIn(b"rival.example", theirs.content)
