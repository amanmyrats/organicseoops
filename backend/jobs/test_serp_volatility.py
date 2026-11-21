from datetime import date, datetime, timezone as dt_timezone

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import JobRun, RankObservation, TrackedKeyword
from .serp_volatility import compute, edit_distance, normalize_url, top_ten

WEEK_1, WEEK_2, WEEK_3 = date(2026, 11, 2), date(2026, 11, 9), date(2026, 11, 16)
BASE = [f"https://site{n}.example.com/page" for n in range(1, 11)]


def rows_for(urls):
    """Stored shape: our own result in `own_results`, every other row in `competitors`, in any order."""
    own, others = [], []
    for rank, url in enumerate(urls, 1):
        entry = {"rank_group": rank, "rank_absolute": rank, "url": url}
        (own if "own.example.com" in url else others).append(entry)
    return own, [{**row, "domain": "x"} for row in others]


def observation(pk, keyword_id, period, urls, hour=6):
    own, others = rows_for(urls)
    return {"id": pk, "keyword_id": keyword_id, "period_start": period,
            "observed_at": datetime(period.year, period.month, period.day, hour, tzinfo=dt_timezone.utc),
            "own_results": own, "competitors": others}


def keyword(pk, text="shoes", tags=(), device="mobile"):
    return {"id": pk, "keyword": text, "location_code": 2840, "language_code": "en", "device": device,
            "tags": list(tags)}


class SerpVolatilityComputeTests(SimpleTestCase):
    """C21.1a: normalized edit distance of consecutive sampled top 10s; nothing imputed."""

    def test_edit_distance_and_top_ten_rebuild(self):
        self.assertEqual(edit_distance(BASE, BASE), 0)
        self.assertEqual(edit_distance(BASE, [BASE[1], BASE[0], *BASE[2:]]), 2)
        self.assertEqual(edit_distance(BASE, [*BASE[:9], "https://new.example.com/"]), 1)
        self.assertEqual(edit_distance(BASE[:3], BASE[:2]), 1)
        self.assertEqual(edit_distance(["a"], ["b"]), 1)
        self.assertEqual(edit_distance([], BASE[:4]), 4)
        self.assertEqual(normalize_url("HTTPS://Site1.Example.com#top"), normalize_url("https://site1.example.com/"))
        self.assertNotEqual(normalize_url("https://a.example.com/X"), normalize_url("https://a.example.com/x"))
        # Our rows and the others merge by rank; malformed items are skipped; ties on rank_group use rank_absolute.
        row = {"own_results": [{"rank_group": 2, "rank_absolute": 3, "url": "https://own.example.com/"}, "junk",
                               {"rank_group": 2, "rank_absolute": 3, "url": ""}],
               "competitors": [{"rank_group": 1, "rank_absolute": 1, "url": "https://a.example.com/"},
                               {"rank_group": 2, "rank_absolute": 2, "url": "https://b.example.com/", "domain": "b"},
                               {"rank_group": True, "rank_absolute": 4, "url": "https://skip.example.com/"}]}
        self.assertEqual(top_ten(row), ["https://a.example.com/", "https://b.example.com/",
                                        "https://own.example.com/"])
        self.assertEqual(top_ten({"own_results": None, "competitors": None}), [])
        self.assertEqual(len(top_ten({"own_results": [], "competitors": [
            {"rank_group": n, "rank_absolute": n, "url": f"https://r{n}.example.com/"} for n in range(1, 13)]})), 10)

    def test_pairs_means_gaps_and_reasons(self):
        swapped = [BASE[1], BASE[0], *BASE[2:]]
        replaced = [*swapped[:9], "https://new.example.com/"]
        rows = [observation(1, 7, WEEK_1, BASE, hour=3), observation(2, 7, WEEK_1, BASE, hour=9),  # same period twice
                observation(3, 7, WEEK_2, swapped), observation(4, 7, WEEK_3, replaced),
                observation(5, 8, WEEK_1, BASE),  # one sample only
                observation(6, 9, WEEK_1, BASE), observation(7, 9, WEEK_2, []),  # empty top 10
                observation(8, 99, WEEK_1, BASE)]  # not a listed keyword
        result = compute([keyword(7, "shoes", tags=["Brand"]), keyword(8, "boots"), keyword(9, "sandals"),
                          keyword(10, "never sampled")], rows)
        shoes, boots, sandals, never = result["keywords"]
        self.assertEqual((shoes["periods_sampled"], shoes["pairs_with_distance"]), (3, 2))
        self.assertEqual([(p["from_period"], p["to_period"], p["days_apart"], p["distance"], p["edits"],
                           p["results_compared"], p["entered"], p["left"]) for p in shoes["pairs"]],
                         [("2026-11-02", "2026-11-09", 7, "0.200", 2, 10, 0, 0),
                          ("2026-11-09", "2026-11-16", 7, "0.100", 1, 10, 1, 1)])
        self.assertEqual((shoes["mean_distance"], shoes["latest_distance"], shoes["mean_days_apart"], shoes["reason"]),
                         ("0.150", "0.100", "7.0", None))
        self.assertEqual((boots["mean_distance"], boots["reason"], boots["pairs"], boots["periods_sampled"]),
                         (None, "needs_two_sampled_periods", [], 1))
        self.assertEqual((sandals["mean_distance"], sandals["reason"], sandals["pairs"][0]["distance"],
                          sandals["pairs"][0]["reason"]), (None, "no_pair_with_results", None, "empty_top_10"))
        self.assertEqual((never["reason"], never["mean_days_apart"]), ("no_observations", None))
        self.assertNotIn("_mean", shoes)
        summary = result["summary"]
        self.assertEqual((summary["mean_distance"], summary["keywords_with_distance"],
                          summary["keywords_without_distance"], summary["keywords_total"]), ("0.150", 1, 3, 4))
        self.assertEqual(result["method_version"], "serp-volatility-v1")
        # Rounding is half-up on the exact fraction: 1 edit of 3 results reads 0.333, never 0 or 1.
        thirds = compute([keyword(1)], [observation(1, 1, WEEK_1, BASE[:3]),
                                        observation(2, 1, WEEK_2, [*BASE[:2], "https://new.example.com/"])])
        self.assertEqual(thirds["keywords"][0]["mean_distance"], "0.333")
        # No keyword with a distance: no number and a reason, never 0.
        empty = compute([keyword(1)], [])
        self.assertEqual((empty["summary"]["mean_distance"], empty["summary"]["reason"]),
                         (None, "no_keyword_with_two_sampled_periods"))

    def test_only_the_newest_fourteen_pairs_are_read(self):
        rows = [observation(n, 1, date.fromordinal(739000 + 7 * n), BASE if n % 2 else [BASE[1], BASE[0], *BASE[2:]])
                for n in range(1, 21)]
        keyword_row = compute([keyword(1)], rows)["keywords"][0]
        self.assertEqual((keyword_row["periods_sampled"], len(keyword_row["pairs"]), keyword_row["mean_distance"]),
                         (15, 14, "0.200"))
        self.assertEqual(keyword_row["pairs"][-1]["to_period"], date.fromordinal(739000 + 7 * 20).isoformat())


class SerpVolatilityApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("volatility-owner@example.com", password="test-password")
        self.stranger = users.create_user("volatility-stranger@example.com", password="test-password")
        for user in (self.owner, self.stranger):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Volatility org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Volatility project",
                                      canonical_origin="https://own.example.com")
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other volatility org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/volatility/"
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def track(self, project, user, text, tags=(), device="mobile"):
        return TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device=device, tags=list(tags), created_by=user)

    def observe(self, project, user, item, period, urls):
        self.jobs += 1
        job = JobRun.objects.create(organization=project.organization, project=project, actor=user,
                                    handler="serp_volatility_fixture", method_version="fixture",
                                    input_snapshot={"query": item.keyword}, idempotency_key=f"volatility-{self.jobs}")
        own, others = rows_for(urls)
        return RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=datetime(period.year, period.month, period.day, 6, tzinfo=dt_timezone.utc),
            origin=project.canonical_origin, own_results=own, competitors=others, ai_overview="absent")

    def test_viewer_reads_project_scoped_volatility_with_filters(self):
        swapped = [BASE[1], BASE[0], *BASE[2:]]
        shoes = self.track(self.project, self.owner, "shoes", tags=["Brand"])
        boots = self.track(self.project, self.owner, "boots", device="desktop")
        self.observe(self.project, self.owner, shoes, WEEK_1, BASE)
        self.observe(self.project, self.owner, shoes, WEEK_2, swapped)
        self.observe(self.project, self.owner, boots, WEEK_1, BASE)
        theirs = self.track(self.other, self.stranger, "shoes")
        self.observe(self.other, self.stranger, theirs, WEEK_1, ["https://other.example.com/a"])
        # A row filed under another project never counts for ours, even when it names our keyword.
        self.observe(self.other, self.stranger, shoes, WEEK_3, ["https://other.example.com/b"])

        viewer = get_user_model().objects.create_user("volatility-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        response = self.client_for(viewer).get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual((data["project_id"], data["method_version"], data["filters"]),
                         (self.project.pk, "serp-volatility-v1", {"tag": None, "device": None}))
        self.assertEqual([row["keyword"] for row in data["keywords"]], ["boots", "shoes"])
        boots_row, shoes_row = data["keywords"]
        self.assertEqual((shoes_row["mean_distance"], shoes_row["pairs"][0]["days_apart"], shoes_row["reason"]),
                         ("0.200", 7, None))
        self.assertEqual((boots_row["mean_distance"], boots_row["reason"]), (None, "needs_two_sampled_periods"))
        self.assertEqual((data["summary"]["mean_distance"], data["summary"]["keywords_with_distance"]), ("0.200", 1))
        self.assertNotIn(b"other.example.com/b", response.content)

        tagged = self.client_for(viewer).get(self.url, {"tag": " brand "}).json()
        self.assertEqual(([row["keyword"] for row in tagged["keywords"]], tagged["filters"]["tag"]),
                         (["shoes"], "brand"))
        desktop = self.client_for(viewer).get(self.url, {"device": "desktop"}).json()
        self.assertEqual([row["keyword"] for row in desktop["keywords"]], ["boots"])
        none = self.client_for(viewer).get(self.url, {"tag": "missing"}).json()
        self.assertEqual((none["keywords"], none["summary"]["mean_distance"]), ([], None))
        for bad in ("?tag=", "?device=tablet", "?extra=1", "?tag=a&tag=b", "?tag=" + "t" * 41):
            self.assertEqual(self.client_for(viewer).get(self.url + bad).status_code, 400, bad)

        # Another organization's owner cannot read this project; anonymous requests are refused.
        self.assertEqual(self.client_for(self.stranger).get(self.url).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        other_url = (f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}"
                     "/rank-tracking/volatility/")
        self.assertEqual(self.client_for(viewer).get(other_url).status_code, 404)
