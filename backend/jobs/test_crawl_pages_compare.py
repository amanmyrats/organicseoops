from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .crawl_pages_compare import METHOD, absence_complete, compare_memberships, memberships
from .models import CrawlPageSnapshot, CrawlRun, JobRun, JobStatus

O = "https://site.example.com"


def row(path, status=200, *, final=None, error="", reused=None):
    return SimpleNamespace(requested_url=O + path, final_url="" if error else O + (final or path), status_code=status,
                           error_category=error, reused_from_id=reused)


class CrawlPageMembershipTests(SimpleTestCase):
    def test_membership_states_and_classification(self):
        in_scope = lambda url: url.startswith(O) and "?" not in url  # noqa: E731
        base = memberships([row("/a"), row("/b"), row("/c"), row("/d"), row("/e"), row("/x?q=1")], in_scope)
        target = memberships([row("/a", 304, reused=7), row("/b", 404), row("/c", error="timeout"),
                              row("/d", final="/f"), row("/g", 304)], in_scope)
        self.assertEqual(target[O + "/a"]["observation"], "page")  # 304 reuse is still a page
        self.assertEqual(target[O + "/d"], {"observation": "not_a_page", "status_code": 200})  # redirected away
        self.assertEqual(target[O + "/f"]["observation"], "page")
        self.assertEqual(target[O + "/g"]["observation"], "unknown_status")  # 304 without a reused copy
        self.assertEqual(target[O + "/c"]["observation"], "fetch_failed")
        self.assertNotIn(O + "/x?q=1", base)
        # A redirect row never downgrades a URL another row answered as a page.
        both = memberships([row("/p"), row("/q", final="/p")], in_scope)
        self.assertEqual(both[O + "/p"]["observation"], "page")

        def states(**complete):
            rows, counts = compare_memberships(base, target, **complete)
            return {item["url"].removeprefix(O): item["state"] for item in rows}, counts

        complete, counts = states(base_complete=True, target_complete=True)
        self.assertEqual(complete, {"/a": "unchanged", "/b": "lost", "/c": "left", "/d": "lost", "/e": "lost",
                                    "/f": "new"})
        self.assertEqual((counts["lost"], counts["new"], counts["left"]), (3, 1, 1))
        # Partial (or different seeds): only a definite answer (404, redirect) makes a page lost.
        partial, _ = states(base_complete=False, target_complete=False)
        self.assertEqual(partial, {"/a": "unchanged", "/b": "lost", "/c": "left", "/d": "lost", "/e": "left",
                                   "/f": "entered"})
        rows, counts = compare_memberships(None, target, base_complete=False, target_complete=True)
        self.assertEqual({item["state"] for item in rows}, {"no_baseline"})
        self.assertEqual((counts["no_baseline"], rows[0]["base"]), (2, None))
        # A 503 (or 429/403) is unknown, never proof of loss, and makes the crawl's absences indefinite too.
        unavailable = memberships([row("/a"), row("/b", 503)], in_scope)
        self.assertEqual(unavailable[O + "/b"], {"observation": "unknown_status", "status_code": 503})
        self.assertFalse(absence_complete(unavailable, "complete_for_crawl_scope", True))
        self.assertFalse(absence_complete(memberships([row("/a")], in_scope), "complete_for_crawl_scope", False))
        self.assertTrue(absence_complete(memberships([row("/a"), row("/b", 410)], in_scope),
                                         "complete_for_crawl_scope", True))
        before = memberships([row("/a"), row("/b"), row("/c")], in_scope)
        rows, _ = compare_memberships(before, unavailable, base_complete=True,
                                      target_complete=absence_complete(unavailable, "complete_for_crawl_scope", True))
        self.assertEqual({item["url"].removeprefix(O): item["state"] for item in rows},
                         {"/a": "unchanged", "/b": "left", "/c": "left"})


class CrawlPagesCompareApiTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = get_user_model().objects.create_user("pages@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Pages org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Pages project",
                                      canonical_origin="https://pages.example.com")

    def crawl(self, project, paths, *, status=JobStatus.SUCCEEDED, seeds=None, at=None, discovery=None, actor=None):
        origin = project.canonical_origin
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": seeds or [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=len(paths), pages_observed=len(paths), discovery=discovery or {},
                                      completed_at=at or timezone.now())
        for path in paths:
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=origin + path,
                                             final_url=origin + path, status_code=200)
        return run

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_gained_and_lost_pages_of_this_project_only(self):
        now = timezone.now()
        first = self.crawl(self.project, ["/", "/old", "/kept"], at=now - timedelta(days=2))
        second = self.crawl(self.project, ["/", "/kept", "/added"], at=now - timedelta(days=1))
        partial = self.crawl(self.project, ["/"], at=now, discovery={"queue_remaining": 3},
                             status=JobStatus.PARTIALLY_SUCCEEDED)
        cancelled = self.crawl(self.project, ["/"], status=JobStatus.CANCELLED)
        stranger = get_user_model().objects.create_user("pages-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other.example.com")
        foreign = self.crawl(other, ["/"], actor=stranger)
        viewer_user = get_user_model().objects.create_user("pages-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/crawl-pages/compare/"
        p = "https://pages.example.com"

        response = viewer.get(url, {"base": first.pk, "target": second.pk})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        body = response.json()
        self.assertEqual((body["method"], body["seeds_match"]), (METHOD, True))
        self.assertEqual({item["url"]: item["state"] for item in body["rows"]},
                         {p + "/": "unchanged", p + "/kept": "unchanged", p + "/old": "lost", p + "/added": "new"})
        self.assertEqual((body["base"]["crawl_run_id"], body["target"]["coverage_state"]),
                         (first.pk, "complete_for_crawl_scope"))
        # Without base: the previous eligible crawl; a partial target turns lost into left.
        body = viewer.get(url, {"target": partial.pk}).json()
        self.assertEqual(body["base"]["crawl_run_id"], second.pk)
        self.assertEqual(body["target"]["coverage_reasons"], ["job_partially_succeeded", "queue_remaining"])
        self.assertEqual({item["url"]: item["state"] for item in body["rows"]},
                         {p + "/": "unchanged", p + "/kept": "left", p + "/added": "left"})
        # Different seeds: absence is never definite.
        reseeded = self.crawl(self.project, ["/"], seeds=[p + "/", p + "/blog"], at=now + timedelta(seconds=1))
        body = viewer.get(url, {"base": second.pk, "target": reseeded.pk}).json()
        self.assertEqual((body["seeds_match"], body["counts"]["left"], body["counts"]["lost"]), (False, 2, 0))
        body = viewer.get(url, {"target": first.pk}).json()
        self.assertEqual((body["base"], body["counts"]["no_baseline"]), (None, 3))
        # Another project's crawl, a cancelled crawl and unknown ids are not found.
        for params in ({"base": foreign.pk, "target": second.pk}, {"target": foreign.pk},
                       {"target": cancelled.pk}, {"target": 999999}):
            self.assertEqual(viewer.get(url, params).status_code, 404, params)
        for params in ({}, {"base": first.pk}, {"target": "x"}, {"target": second.pk, "base": second.pk},
                       {"target": second.pk, "extra": 1}, {"target": [first.pk, second.pk]}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        outsider_user = get_user_model().objects.create_user("pages-out@example.com", password="test-password")
        outsider = self.client_for(outsider_user)
        self.assertEqual(outsider.get(url, {"target": second.pk}).status_code, 404)
        other_url = f"/api/organizations/{other_org.pk}/projects/{other.pk}/crawl-pages/compare/"
        self.assertEqual(viewer.get(other_url, {"target": foreign.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"target": second.pk}).status_code, 401)
