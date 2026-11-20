from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .crawling import FetchDenied
from .crawl_statistics import (
    METHOD, _canonical_statistics, _graph_statistics, _hreflang_statistics, _markup_statistics,
    _sitemap_statistics, link_importance,
)
from .models import CrawlPageSnapshot, CrawlRun, JobRun, JobStatus

O = "https://site.example.com"
COMPLETE = {"state": "complete_for_crawl_scope", "reasons": []}
PARTIAL = {"state": "partial", "reasons": ["queue_remaining"]}


def row(path, links=(), *, status=200, final=None, error="", canonical="", hreflang=(), data=(), data_errors=(),
        reused=None):
    return SimpleNamespace(
        requested_url=O + path, final_url="" if error else O + (final or path), status_code=None if error else status,
        error_category=error, reused_from_id=reused, canonical_url=canonical, hreflang=list(hreflang),
        structured_data=list(data), structured_data_errors=list(data_errors),
        links=[{"url": O + target, "internal": True} for target in links])


def fixture():
    return [
        row("/", ["/a", "/b", "/old"], canonical=O + "/",
            hreflang=[{"language": "en", "url": O + "/"}, {"language": "tr", "url": O + "/tr"},
                      {"language": "x-default", "url": O + "/"}],
            data=[{"@type": "Organization"}]),
        row("/a", ["/b", "/a", "/d", "/gone", "/failed"],
            hreflang=[{"language": "en_US", "url": O + "/a"}],
            data=[{"@graph": [{"@type": ["Article", "WebPage"]}]}]),
        row("/b", ["/"], canonical=O + "/a", data_errors=[{"block": 1, "category": "invalid_json"}]),
        row("/c", ["/b"], canonical="https://other.example.com/"),
        row("/d", canonical=O + "/d"),
        row("/old", final="/new", canonical=O + "/new"),
        row("/gone", status=404),
        row("/failed", error="timeout"),
    ]


def pages_of(rows):
    from .crawl_statistics import _is_page
    return [page for page in rows if _is_page(page)]


def run_of(*, discovery=None):
    return SimpleNamespace(job=SimpleNamespace(input_snapshot={"seeds": [O + "/"]}), discovery=discovery or {},
                           pages_attempted=8, page_limit=25)


class StubScope:
    def validate_url(self, url):
        if not url.startswith(O):
            raise FetchDenied("outside")
        return url


class CrawlStatisticsPureTests(SimpleTestCase):
    def test_importance_depth_and_link_structure_count_only_pages_and_other_pages_links(self):
        rows = fixture()
        nodes = pages_of(rows)
        self.assertEqual(sorted(page.requested_url.removeprefix(O) for page in nodes),
                         ["/", "/a", "/b", "/c", "/d", "/old"])  # the 404 and the failed fetch are not pages
        graph = _graph_statistics(run_of(discovery={"sitemap_urls": [O + "/c"]}), rows, nodes, COMPLETE)
        scores = {item["url"].removeprefix(O): item for item in graph["link_importance"]["rows"]}
        # /b is linked from three pages and links only to the start page, which therefore ranks first.
        self.assertEqual([item["url"] for item in graph["link_importance"]["rows"][:2]], [O + "/", O + "/b"])
        self.assertEqual((scores["/"]["relative"], scores["/c"]["inbound_links"]), (100.0, 0))
        self.assertLess(scores["/c"]["score"], scores["/d"]["score"])
        self.assertEqual((scores["/a"]["inbound_links"], scores["/a"]["outbound_links"]), (1, 2))  # self-link, 404 ignored
        self.assertEqual(scores["/b"]["inbound_links"], 3)
        self.assertEqual((scores["/"]["depth"], scores["/d"]["depth"], scores["/c"]["depth"]), (0, 2, None))
        self.assertEqual(graph["depth"]["histogram"], [{"depth": 0, "pages": 1}, {"depth": 1, "pages": 3},
                                                       {"depth": 2, "pages": 1}])
        self.assertEqual(graph["depth"]["unreachable"],
                         {"state": "unreachable_candidate", "pages": 1, "urls": [O + "/c"]})
        self.assertEqual(graph["single_inbound"]["urls"], [O + "/a", O + "/d", O + "/old"])
        self.assertEqual(graph["no_inbound"], {"state": "orphan_candidate", "pages": 1,
                                               "urls": [{"url": O + "/c", "in_sitemap": True}]})
        partial = _graph_statistics(run_of(), rows, nodes, PARTIAL)
        self.assertEqual(partial["no_inbound"]["state"], "unknown_partial_coverage")
        self.assertEqual(partial["depth"]["unreachable"]["state"], "unknown_partial_coverage")

    def test_importance_scores_sum_to_one_deterministically_and_share_a_sink_evenly(self):
        edges = {"a": {"b"}, "b": {"a", "c"}, "c": set()}
        first = link_importance(edges, edges)
        self.assertAlmostEqual(sum(first.values()), 1.0, places=9)
        self.assertEqual(first, link_importance(edges, edges))
        self.assertGreater(first["b"], first["c"])
        self.assertEqual(link_importance({}, {}), {})
        self.assertAlmostEqual(link_importance({"x": 1}, {})["x"], 1.0)

    def test_sitemap_against_crawled_pages_and_its_limits(self):
        rows = fixture()
        nodes = pages_of(rows)
        listed = [O + "/", O + "/a", O + "/c", O + "/missing", O + "/gone"]
        found = _sitemap_statistics(run_of(discovery={"sitemap_urls": listed}), rows, nodes)
        self.assertEqual(found["state"], "available")
        self.assertEqual(found["not_attempted"], {"pages": 1, "urls": [O + "/missing"]})
        self.assertEqual(found["sitemap_not_a_page"], {"pages": 1, "urls": [O + "/gone"]})
        self.assertEqual(found["crawled_in_sitemap"], 3)
        self.assertEqual(found["crawled_not_in_sitemap"]["urls"], [O + "/b", O + "/d", O + "/old"])
        # A truncated or failed sitemap read cannot say which crawled pages the sitemap lacks.
        truncated = _sitemap_statistics(run_of(discovery={"sitemap_urls": listed, "truncated": True}), rows, nodes)
        self.assertEqual((truncated["state"], truncated["crawled_not_in_sitemap"]), ("partial", None))
        self.assertEqual(_sitemap_statistics(run_of(), rows, nodes), {"state": "not_recorded"})
        self.assertEqual(_sitemap_statistics(run_of(discovery={"sitemap_urls": []}), rows, nodes)["state"],
                         "none_found")

    def test_canonical_hreflang_and_markup_distributions_use_pages_only(self):
        nodes = pages_of(fixture())
        canonical = _canonical_statistics(nodes, StubScope())
        self.assertEqual({key: canonical[key] for key in ("pages", "absent", "self", "other_in_scope", "outside_scope")},
                         {"pages": 6, "absent": 1, "self": 3, "other_in_scope": 1, "outside_scope": 1})
        self.assertEqual(canonical["other_examples"], [{"url": O + "/b", "canonical_url": O + "/a"}])
        hreflang = _hreflang_statistics(nodes)
        self.assertEqual((hreflang["pages_with_hreflang"], hreflang["pages_without_hreflang"]), (2, 4))
        self.assertEqual((hreflang["malformed_codes"], hreflang["pages_without_x_default"],
                          hreflang["pages_without_self_reference"]), (1, 1, 0))
        self.assertEqual(hreflang["languages"], [{"code": "en", "pages": 1}, {"code": "tr", "pages": 1},
                                                 {"code": "x-default", "pages": 1}])
        markup = _markup_statistics(nodes)
        self.assertEqual((markup["pages_with_markup"], markup["pages_without_markup"],
                          markup["pages_with_invalid_syntax"]), (3, 3, 1))
        self.assertEqual(markup["types"], [{"type": "Article", "pages": 1}, {"type": "Organization", "pages": 1},
                                           {"type": "WebPage", "pages": 1}])


class CrawlStatisticsApiTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = self.user("stats@example.com")
        self.organization = create_organization(user=self.owner, name="Stats org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Stats project",
                                      canonical_origin="https://stats.example.com")

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def crawl(self, project, pages, *, status=JobStatus.SUCCEEDED, at=None, actor=None):
        origin = project.canonical_origin
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=len(pages), pages_observed=len(pages),
                                      discovery={"sitemap_urls": [origin + "/"]}, completed_at=at or timezone.now())
        for path, links in pages.items():
            CrawlPageSnapshot.objects.create(
                crawl_run=run, project=project, requested_url=origin + path, final_url=origin + path, status_code=200,
                links=[{"url": origin + target, "internal": True} for target in links])
        return run

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_this_projects_latest_completed_crawl_only(self):
        now = timezone.now()
        old = self.crawl(self.project, {"/": ["/a"], "/a": []}, at=now - timedelta(days=1))
        latest = self.crawl(self.project, {"/": ["/a", "/b"], "/a": ["/b"], "/b": []}, at=now)
        self.crawl(self.project, {"/": []}, status=JobStatus.CANCELLED, at=now + timedelta(days=1))
        stranger = self.user("stats-other@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other org"), user=stranger,
                               name="Other", canonical_origin="https://other.example.com")
        foreign = self.crawl(other, {"/": []}, actor=stranger)
        viewer_user = self.user("stats-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/crawl-statistics/"

        body = viewer.get(url).json()  # defaults to the latest completed crawl; the cancelled one is not eligible
        self.assertEqual((body["method"], body["crawl"]["crawl_run_id"], body["pages_counted"]),
                         (METHOD, latest.pk, 3))
        self.assertEqual(body["links"]["depth"]["histogram"], [{"depth": 0, "pages": 1}, {"depth": 1, "pages": 2}])
        self.assertEqual(body["sitemap"]["crawled_not_in_sitemap"]["pages"], 2)
        self.assertEqual(viewer.get(url, {"crawl": old.pk}).json()["crawl"]["crawl_run_id"], old.pk)
        self.assertEqual(viewer.get(url, {"crawl": foreign.pk}).status_code, 404)  # another project's crawl
        self.assertEqual(viewer.get(url, {"crawl": "abc"}).status_code, 400)
        self.assertEqual(viewer.get(url, {"crawl": old.pk, "x": "1"}).status_code, 400)
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(url).status_code, 404)  # another organization's user sees no project
        self.assertEqual(Client().get(url).status_code, 401)
        foreign_url = f"/api/organizations/{other.organization_id}/projects/{other.pk}/crawl-statistics/"
        self.assertEqual(outsider.get(foreign_url, {"crawl": latest.pk}).status_code, 404)  # not that project's crawl
        self.assertEqual(self.client_for(self.owner).get(foreign_url).status_code, 404)  # not the owner's project
        newcomer = self.user("stats-new@example.com")
        empty = create_project(organization=create_organization(user=newcomer, name="Empty org"), user=newcomer,
                               name="Empty", canonical_origin="https://empty.example.com")
        self.assertEqual(self.client_for(newcomer).get(
            f"/api/organizations/{empty.organization_id}/projects/{empty.pk}/crawl-statistics/").json(),
            {"project_id": empty.pk, "method": METHOD, "crawl": None})
