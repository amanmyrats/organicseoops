from datetime import date, datetime, timedelta, timezone as dt_timezone

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project

from .competitor_candidates import MAX_AGE_DAYS
from .keyword_gap import categories_for, keyword_gap
from .models import JobRun, RankObservation, TrackedKeyword

NOW = datetime(2026, 11, 17, 12, tzinfo=dt_timezone.utc)


def entry(keyword_id, you, rows, days_ago=1):
    return {"keyword_id": keyword_id, "keyword": f"keyword {keyword_id}", "location_code": 2840,
            "language_code": "en", "device": "mobile", "observed_at": NOW - timedelta(days=days_ago), "position": you,
            "competitors": [{"rank_group": rank, "rank_absolute": rank, "url": f"https://{site}/", "domain": site}
                            for rank, site in rows]}


def run(entries, selected=("a.example", "b.example"), **extra):
    return keyword_gap(entries, tracked=extra.pop("tracked", len(entries)), selected=list(selected),
                       defaulted=extra.pop("defaulted", True), configured_total=extra.pop("configured_total", 2),
                       now=NOW)


class KeywordGapComputeTests(SimpleTestCase):
    def test_categories_overlap_ties_are_neither_strong_nor_weak_and_absence_is_not_zero(self):
        self.assertEqual(categories_for(3, [1, 5]), ["shared"])
        self.assertEqual(categories_for(1, [2, 3]), ["shared", "strong"])
        self.assertEqual(categories_for(9, [2, 3]), ["weak", "shared"])
        self.assertEqual(categories_for(None, [2, 4]), ["missing", "untapped"])
        self.assertEqual(categories_for(None, [2, None]), ["untapped"])
        self.assertEqual(categories_for(2, [None, None]), ["unique"])
        self.assertEqual(categories_for(1, [3, None]), ["strong"])
        self.assertEqual(categories_for(8, [3, None]), ["weak"])
        self.assertEqual(categories_for(3, [3, None]), [])
        self.assertEqual(categories_for(None, [None, None]), [])

    def test_rows_counts_denominators_and_keywords_nobody_is_in(self):
        entries = [entry(1, 3, [(1, "a.example"), (5, "www.b.example"), (2, "other.example")]),
                   entry(2, None, [(2, "a.example"), (4, "b.example")]),
                   entry(3, 2, []), entry(4, None, [(1, "other.example")]),
                   entry(5, 1, [(2, "a.example"), (2, "a.example"), (6, "a.example")]),
                   entry(6, 7, [(3, "a.example")], days_ago=MAX_AGE_DAYS + 1)]
        data = run(entries, tracked=8)
        self.assertEqual((data["method"], data["reason"], data["keywords_sampled"], data["keywords_with_stale_sample"],
                          data["keywords_without_sample"], data["not_in_top_10_for_anyone"], data["rows_total"]),
                         ("serp-keyword-gap-v1", None, 5, 1, 2, 1, 4))
        # The other site and the stale sample never count; `www.` is the same site; the best rank per site wins.
        self.assertEqual(data["counts"], {"missing": 1, "untapped": 1, "weak": 0, "shared": 1, "strong": 1, "unique": 1})
        self.assertEqual([(row["keyword_id"], row["you"], [item["rank_group"] for item in row["competitors"]],
                           row["categories"]) for row in data["rows"]],
                         [(2, None, [2, 4], ["missing", "untapped"]), (1, 3, [1, 5], ["shared"]),
                          (5, 1, [2, None], ["strong"]), (3, 2, [None, None], ["unique"])])
        self.assertEqual(data["competitors"], {"selected": ["a.example", "b.example"], "defaulted": True,
                                               "configured_total": 2, "max": 4})

    def test_stale_and_malformed_rows_are_left_out_and_unavailable_states_have_a_reason(self):
        bad = entry(1, 4, [(1, "a.example")])
        bad["competitors"] += [{"rank_group": 0, "domain": "a.example"}, {"rank_group": 11, "domain": "a.example"},
                               {"rank_group": 2, "domain": 7}, "text", {"rank_group": True, "domain": "b.example"}]
        data = run([bad, entry(2, 5, [(2, "a.example")]), entry(3, None, [(3, "b.example")])])
        self.assertEqual((data["reason"], data["invalid_rows"]), (None, 5))
        self.assertEqual([(row["keyword_id"], row["categories"]) for row in data["rows"]],
                         [(3, ["untapped"]), (1, ["weak"]), (2, ["weak"])])
        few = run([entry(1, 1, [(2, "a.example")]), entry(2, None, [(2, "a.example")])])
        self.assertEqual((few["reason"], few["rows"], few["counts"]["untapped"], few["keywords_sampled"]),
                         ("too_few_sampled_keywords", [], 0, 2))
        self.assertEqual(run([], tracked=4)["reason"], "no_recent_samples")
        none = run([entry(n, 1, [(2, "a.example")]) for n in range(1, 5)], selected=[], configured_total=0)
        self.assertEqual((none["reason"], none["rows"]), ("no_configured_competitors", []))
        old = [entry(n, 1, [(2, "a.example")], days_ago=MAX_AGE_DAYS + 1) for n in range(1, 5)]
        self.assertEqual((run(old)["reason"], run(old)["keywords_with_stale_sample"]), ("no_recent_samples", 4))


class KeywordGapApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("gap-owner@example.com", password="test-password")
        self.stranger = users.create_user("gap-stranger@example.com", password="test-password")
        for user in (self.owner, self.stranger):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Gap org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Gap",
                                      canonical_origin="https://metrics.example.com")
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other gap org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/keyword-gap/"
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def observe(self, project, user, text, you, rows, days_ago=1):
        self.jobs += 1
        item = TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", created_by=user)
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="rank_metrics_fixture", method_version="fixture",
                                    input_snapshot={"query": text}, idempotency_key=f"gap-{self.jobs}")
        RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=date(2026, 11, 9),
            observed_at=timezone.now() - timedelta(days=days_ago), origin=project.canonical_origin,
            position=you, rank_absolute=you, landing_url="https://metrics.example.com/p" if you else "",
            competitors=[{"rank_group": rank, "rank_absolute": rank, "url": f"https://{site}/", "domain": site}
                         for rank, site in rows], ai_overview="absent")
        return item

    def test_viewer_reads_this_projects_gap_nothing_is_saved_and_bad_competitors_are_refused(self):
        ProjectConfiguration.objects.create(project=self.project, competitor_origins=[
            "https://www.rival.example", "https://second.example", "https://metrics.example.com"])
        self.observe(self.project, self.owner, "shoes", None, [(1, "rival.example"), (3, "second.example")])
        self.observe(self.project, self.owner, "boots", 2, [(4, "www.rival.example")])
        self.observe(self.project, self.owner, "caps", 5, [(1, "rival.example"), (2, "second.example")])
        self.observe(self.project, self.owner, "hats", 1, [(2, "rival.example")], days_ago=120)
        for name in ("a", "b", "c"):  # Another project's samples never count for ours.
            self.observe(self.other, self.stranger, f"x{name}", 1, [(2, "intruder.example")])
        viewer = get_user_model().objects.create_user("gap-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        before = (JobRun.objects.count(), RankObservation.objects.count())

        response = self.client_for(viewer).get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        # Our own origin is not a competitor; the two configured sites are used by default.
        self.assertEqual((data["project_id"], data["method"], data["reason"], data["competitors"]["selected"],
                          data["competitors"]["defaulted"], data["keywords_sampled"], data["keywords_with_stale_sample"]),
                         (self.project.pk, "serp-keyword-gap-v1", None, ["rival.example", "second.example"], True, 3, 1))
        self.assertEqual([(row["keyword"], row["you"], [item["rank_group"] for item in row["competitors"]],
                           row["categories"]) for row in data["rows"]],
                         [("shoes", None, [1, 3], ["missing", "untapped"]), ("caps", 5, [1, 2], ["weak", "shared"]),
                          ("boots", 2, [4, None], ["strong"])])
        self.assertNotIn(b"intruder.example", response.content)
        # The picker's list is the configured sites in server form (the same host rule `?competitor=` is checked with).
        self.assertEqual(data["competitors"]["configured"], ["rival.example", "second.example"])
        picked = self.client_for(viewer).get(self.url, {"competitor": ["www.second.example"]}).json()
        self.assertEqual((picked["competitors"]["selected"], picked["competitors"]["defaulted"],
                          picked["competitors"]["configured_total"]), (["second.example"], False, 2))
        self.assertEqual([(row["keyword"], row["categories"]) for row in picked["rows"]],
                         [("shoes", ["missing", "untapped"]), ("caps", ["weak", "shared"]), ("boots", ["unique"])])
        self.assertEqual((JobRun.objects.count(), RankObservation.objects.count()), before)

        for bad in ({"competitor": "unconfigured.example"}, {"competitor": "metrics.example.com"},
                    {"competitor": ["rival.example", "second.example", "a.example", "b.example", "c.example"]},
                    {"other": "1"}):
            self.assertEqual(self.client_for(viewer).get(self.url, bad).status_code, 400, bad)
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        self.assertEqual(self.client_for(viewer).post(self.url).status_code, 405)
        theirs = self.client_for(self.stranger).get(
            f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}/rank-tracking/keyword-gap/")
        self.assertEqual((theirs.status_code, theirs.json()["reason"]), (200, "no_configured_competitors"))
        self.assertNotIn(b"rival.example", theirs.content)
