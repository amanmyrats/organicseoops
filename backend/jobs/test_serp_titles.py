"""C27.1a: the shown SERP title is captured without risk to the paid job, compared with the crawled title by fixed
rules, and served from stored data only."""
from datetime import timedelta

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import CrawlPageSnapshot, CrawlRun, JobRun, JobStatus, RankObservation, TrackedKeyword
from .serp import TITLE_LIMIT, parse_observation
from .serp_titles import MAX_ROWS, compare_titles
from .test_rank_tracking import organic, serp_payload

DATA = {"engine": "google", "query": "shoes", "location_code": 2840, "language_code": "en", "device": "mobile",
        "origin": "https://rank.example.com", "max_cost_usd": "0.01"}


class SerpTitleParseTests(SimpleTestCase):
    def rows(self, *items):
        return parse_observation(serp_payload("shoes", list(items)), DATA)["rows"]

    def test_title_is_kept_cleaned_and_bounded_and_a_bad_title_never_fails_the_observation(self):
        rows = self.rows(
            {**organic(1, "https://rank.example.com/a"), "title": "  Koşu\tayakkabısı \x00\n | Mağaza  "},
            {**organic(2, "https://rank.example.com/b"), "title": "x" * 500},
            {**organic(3, "https://rank.example.com/c"), "title": "   "},
            {**organic(4, "https://rank.example.com/d"), "title": 5},
            {**organic(5, "https://rank.example.com/e"), "title": ["a"]},
            organic(6, "https://rank.example.com/f"),
            {**organic(7, "https://rank.example.com/g"), "title": "a\ud800b\udfffc"},
            {**organic(8, "https://rank.example.com/h"), "title": "\ud800"})
        self.assertEqual(rows[0]["title"], "Koşu ayakkabısı | Mağaza")
        self.assertEqual(len(rows[1]["title"]), TITLE_LIMIT)
        for row in rows[2:6] + rows[7:]:
            self.assertNotIn("title", row)
        # Lone surrogates would be refused by PostgreSQL's jsonb and fail the paid job's save.
        self.assertEqual(rows[6]["title"], "abc")

    def test_titles_are_shed_before_a_large_observation_is_refused(self):
        # Characters outside the BMP take 12 bytes each in the stored JSON, so ten such titles overflow the 24 KiB cap.
        items = [{**organic(rank, "https://rank.example.com/" + "p" * 960 + str(rank)), "title": "😀" * TITLE_LIMIT}
                 for rank in range(1, 11)]
        hosts = [f"{'a' * 60}.{'b' * 60}.{'c' * 60}.cited{n:02d}.example.com" for n in range(20)]
        output = parse_observation(serp_payload("shoes", [
            {"type": "ai_overview", "references": [{"domain": host} for host in hosts]}, *items]), DATA)
        self.assertEqual(len(output["rows"]), 10)
        self.assertTrue(all("title" not in row for row in output["rows"]))
        # The titles go first: the AI Overview citations (an older fact) are kept.
        self.assertEqual((output["ai_overview"]["state"], output["ai_overview"]["reference_hosts"]),
                         ("loaded", sorted(hosts)))


class CompareTitlesTests(SimpleTestCase):
    def test_each_rule_in_order(self):
        self.assertEqual(compare_titles("Running  Shoes", "running shoes"), ("same", None))
        self.assertEqual(compare_titles("ŞEKER Shop", "şeker shop"), ("same", None))
        self.assertEqual(compare_titles("Best running shoes for flat feet in 2026 reviewed",
                                        "Best running shoes for flat feet in…"), ("truncated", None))
        self.assertEqual(compare_titles("Best running shoes for flat feet", "Best running shoes for ..."),
                         ("truncated", None))
        self.assertEqual(compare_titles("Running shoes", "Running shoes | Acme"), ("extended", None))
        self.assertEqual(compare_titles("Running shoes | Acme Store", "Running shoes"), ("shortened", None))
        self.assertEqual(compare_titles("Running shoes review", "Buy cheap running shoes online"),
                         ("rewritten", 0.33))
        # An ellipsis whose text is not the start of our title is a rewrite, not a cut.
        self.assertEqual(compare_titles("Running shoes", "Cheap boots…")[0], "rewritten")
        self.assertEqual(compare_titles("Alpha", "Omega"), ("rewritten", 0.0))


@override_settings(STORAGES=TEST_STORAGES)
class TitleRewriteApiTests(TransactionTestCase):
    def setUp(self):
        self.owner = self.user("title-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Title org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Title project",
                                      canonical_origin="https://title.example.com")
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/title-rewrites/"
        self.now = timezone.now()

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def crawl(self, project, pages, *, status=JobStatus.SUCCEEDED, at=None, actor=None):
        origin = project.canonical_origin
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=25,
                                      pages_attempted=len(pages), pages_observed=len(pages),
                                      discovery={"sitemap_urls": [origin + "/"]}, completed_at=at or timezone.now())
        for path, fields in pages.items():
            fields = {"status_code": 200, "requested_url": origin + path, "final_url": origin + path, **fields}
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, **fields)
        return run

    def keyword(self, project, text, actor=None):
        return TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", created_by=actor or self.owner)

    def sample(self, project, keyword, own, *, at=None, actor=None):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")  # Any job satisfies the link.
        best = own[0] if own else None
        return RankObservation.objects.create(
            project=project, keyword=keyword, job=job, method_version="rank-observation-v1",
            period_start=(at or self.now).date(), observed_at=at or self.now, origin=project.canonical_origin,
            position=best and best["rank_group"], rank_absolute=best and best["rank_absolute"],
            landing_url=best["url"] if best else "", own_results=own, ai_overview="absent")

    def entry(self, rank, path, title=None):
        item = {"rank_group": rank, "rank_absolute": rank + 1, "url": "https://title.example.com" + path}
        return {**item, "title": title} if title else item

    def test_viewer_reads_each_comparison_state_from_stored_data_only(self):
        past = self.now - timedelta(days=2)
        self.crawl(self.project, {"/old": {"title": "Old crawl title"}, "/": {"title": "Home"},
                                  "/cached": {"title": "Cached page"}}, at=past - timedelta(days=5))
        prior = CrawlPageSnapshot.objects.get(project=self.project, requested_url="https://title.example.com/cached")
        self.crawl(self.project, {
            # An unchanged page of a recrawl is a 304 that copied the prior snapshot's title.
            "/cached": {"title": "Cached page", "status_code": 304, "reused_from": prior},
            "/shoes": {"title": "Running shoes"}, "/boots": {"title": "Boots for winter hiking and camping trips"},
            "/rain": {"title": "Rain jackets"}, "/empty": {"title": ""},
            "/moved": {"title": "Moved page", "requested_url": "https://title.example.com/was"},
            "/gone": {"title": "Gone", "status_code": 404}}, at=past)
        # A cancelled newer crawl is never used, and neither are crawls of another tenant.
        self.crawl(self.project, {"/shoes": {"title": "Cancelled crawl title"}}, status=JobStatus.CANCELLED, at=self.now)
        stranger = self.user("title-other@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other"), user=stranger,
                               name="Other", canonical_origin="https://foreign-title.example.com")
        self.crawl(other, {"/shoes": {"title": "Foreign title"}}, actor=stranger)

        own = [self.entry(1, "/shoes", "Running shoes | Acme"), self.entry(2, "/boots", "Boots for winter hiking and…"),
               self.entry(3, "/rain", "Waterproof coats"), self.entry(4, "/empty", "Whatever"),
               self.entry(5, "/missing", "Not crawled"), self.entry(6, "/old"), self.entry(7, "/was", "Moved page"),
               self.entry(8, "/gone", "Gone"), self.entry(9, "/", "Home"), self.entry(10, "/cached", "Cached page")]
        shoes = self.keyword(self.project, "shoes")
        self.sample(self.project, shoes, [self.entry(1, "/rain", "Older sample title")], at=past - timedelta(days=1))
        self.sample(self.project, shoes, own, at=past + timedelta(hours=1))
        self.sample(self.project, self.keyword(self.project, "unranked"), [])
        stranger_keyword = self.keyword(other, "shoes", actor=stranger)
        self.sample(other, stranger_keyword, [{**self.entry(1, "/shoes", "Foreign shown")}], actor=stranger)

        response = self.client_for(self.owner).get(self.url)
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["project_id"], body["method"], body["keywords_sampled"], body["rows_truncated"]),
                         (self.project.pk, "serp-title-compare-v1", 1, False))
        rows = {row["url"].removeprefix("https://title.example.com"): row for row in body["rows"]}
        self.assertEqual({path: (row["status"], row["reason"]) for path, row in rows.items()}, {
            "/shoes": ("extended", None), "/boots": ("truncated", None), "/rain": ("rewritten", None),
            "/empty": ("not_comparable", "no_crawl_title"), "/missing": ("not_comparable", "no_crawled_page"),
            "/old": ("not_comparable", "no_shown_title"), "/was": ("same", None),
            "/gone": ("not_comparable", "no_crawled_page"), "/": ("same", None), "/cached": ("same", None)})
        self.assertEqual((rows["/shoes"]["shown_title"], rows["/shoes"]["crawled_title"], rows["/rain"]["similarity"]),
                         ("Running shoes | Acme", "Running shoes", 0.0))
        self.assertFalse(rows["/shoes"]["crawl_is_newer"])
        self.assertIsNotNone(rows["/shoes"]["crawl_run_id"])
        # `/` and `/old` only exist in the older crawl: still used, with its own date.
        self.assertNotEqual(rows["/"]["crawl_run_id"], rows["/shoes"]["crawl_run_id"])
        self.assertEqual(body["counts"], {"same": 3, "truncated": 1, "extended": 1, "shortened": 0, "rewritten": 1,
                                          "not_comparable": 4})
        self.assertEqual(body["rewrite_count"], 2)
        # Rewrites first, then not-rewritten rows; the foreign title never appears.
        self.assertEqual([row["status"] for row in body["rows"]][:2], ["extended", "rewritten"])
        self.assertNotIn("Foreign", response.content.decode())
        self.assertGreaterEqual(len(body["methodology"]), 3)
        self.assertEqual(MAX_ROWS, 200)

        # A crawl newer than the sample is flagged.
        self.crawl(self.project, {"/shoes": {"title": "Running shoes new"}}, at=self.now)
        newer = {row["url"]: row for row in self.client_for(self.owner).get(self.url).json()["rows"]}
        self.assertTrue(newer["https://title.example.com/shoes"]["crawl_is_newer"])

    def test_roles_and_projects_are_enforced_and_the_read_takes_no_parameters(self):
        viewer = self.user("title-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        self.assertEqual(self.client_for(viewer).get(self.url).status_code, 200)
        self.assertEqual(self.client_for(self.owner).get(self.url + "?x=1").status_code, 400)
        client = self.client_for(self.owner)
        self.assertEqual(client.post(self.url, HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value).status_code, 405)
        self.assertEqual(self.client.get(self.url).status_code, 401)
        stranger = self.user("title-stranger@example.com")
        self.assertEqual(self.client_for(stranger).get(self.url).status_code, 404)
        empty = self.client_for(self.owner).get(self.url).json()
        self.assertEqual((empty["keywords_sampled"], empty["rows"], empty["rewrite_count"]), (0, [], 0))
