from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings

from tenancy.models import DomainAlias, MembershipRole, OrganizationMembership, Project, ProjectConfiguration
from tenancy.project_scope import SourceScope
from tenancy.services import create_organization, create_project

from .backlink_compare import METHOD, compare_members
from .backlink_index import execute_snapshot, queue_snapshot, scope_block, scoped_sample
from .models import JobRun
from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .test_dataforseo_profiles import STAMP, envelope


class BacklinkSampleMembershipTests(SimpleTestCase):
    def test_absence_from_a_sample_is_only_entered_or_left(self):
        previous = {"https://a.example.org/p": {"url_to": "x"}, "https://b.example.org/p": {"url_to": "x"}}
        current = {"https://b.example.org/p": {"url_to": "y"}, "https://c.example.org/p": {"url_to": "x"}}
        rows, counts = compare_members(previous, current)
        self.assertEqual({row["key"]: row["state"] for row in rows}, {"https://a.example.org/p": "left",
            "https://b.example.org/p": "unchanged", "https://c.example.org/p": "entered"})
        self.assertEqual((counts["new"], counts["lost"], counts["entered"], counts["left"]), (0, 0, 1, 1))
        # Attributes are served beside the state and never decide it.
        self.assertEqual(rows[1]["previous"], {"url_to": "x"})
        self.assertEqual(rows[1]["current"], {"url_to": "y"})
        rows, counts = compare_members(None, current)
        self.assertEqual(({row["state"] for row in rows}, counts["no_baseline"]), ({"no_baseline"}, 2))
        self.assertIsNone(rows[0]["previous"])


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkCompareApiTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp_profiles = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job

    def setUp(self):
        self.setUp_profiles()
        # Aliases are part of the stored source proof, so add them before any snapshot.
        DomainAlias.objects.create(organization=self.organization, project=self.project, origin="https://alias.example.com")

    def payload(self, target, *sources, total=None, paths=None):
        data = {"target": target, "mode": "as_is", "limit": 20, "offset": 0, "backlinks_status_type": "all",
                "include_subdomains": False, "exclude_internal_backlinks": True, "rank_scale": "one_thousand",
                "order_by": ["last_seen,desc"]}
        items = [{"type": "backlink", "url_from": source, "url_to": f"https://{target}{(paths or {}).get(source, '/guide')}",
                  "item_type": "anchor", "anchor": "Guide", "first_seen": STAMP, "last_seen": STAMP, "is_lost": False,
                  "is_new": True, "dofollow": True} for source in sources]
        return envelope(data, {"target": target, "mode": "as_is", "total_count": total if total is not None else len(items),
                               "items_count": len(items), "items": items})

    def snapshot(self, key, *sources, project=None, actor=None, origin="https://traffic.example.com", paths=None):
        project, actor = project or self.project, actor or self.owner
        data = {"scope": "project", "origin": origin, "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=project, actor=actor, data=data, revision=self.config.revision, request_key=key)
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job,
                                     self.payload(origin.removeprefix("https://"), *sources, paths=paths)))
        return job

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_entered_and_left_referring_pages_and_hosts_of_this_project_only(self):
        first = self.snapshot("backlink-compare-01", "https://a.example.org/p", "https://b.example.org/p")
        alias = self.snapshot("backlink-compare-02", "https://z.example.org/p", origin="https://alias.example.com")
        second = self.snapshot("backlink-compare-03", "https://b.example.org/p", "https://b.example.org/q",
                               "https://c.example.org/p")
        stranger = get_user_model().objects.create_user("backlink-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other backlink org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-links.example.com")
        foreign = self.snapshot("backlink-compare-04", "https://a.example.org/p", project=other, actor=stranger,
                                origin="https://other-links.example.com")
        viewer_user = get_user_model().objects.create_user("backlink-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/compare/"

        # Without base: the previous eligible snapshot of the same target (the alias snapshot is skipped).
        response = viewer.get(url, {"target": second.pk})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        body = response.json()
        self.assertEqual((body["method"], body["base"]["job_id"], body["target"]["hostname"]),
                         (METHOD, first.pk, "traffic.example.com"))
        self.assertFalse(body["target"]["has_more"])  # Even a full sample never makes absence definite.
        self.assertEqual({row["key"]: row["state"] for row in body["referring_pages"]["rows"]},
                         {"https://a.example.org/p": "left", "https://b.example.org/p": "unchanged",
                          "https://b.example.org/q": "entered", "https://c.example.org/p": "entered"})
        self.assertEqual({row["key"]: row["state"] for row in body["referring_hosts"]["rows"]},
                         {"a.example.org": "left", "b.example.org": "unchanged", "c.example.org": "entered"})
        self.assertEqual((body["referring_pages"]["counts"]["lost"], body["referring_pages"]["counts"]["new"]), (0, 0))
        hosts = {row["key"]: row for row in body["referring_hosts"]["rows"]}
        self.assertEqual((hosts["b.example.org"]["previous"], hosts["b.example.org"]["current"]),
                         ({"retained_rows": 1}, {"retained_rows": 2}))
        self.assertTrue(body["referring_pages"]["rows"][2]["current"]["provider_is_new"])  # served, never deciding
        body = viewer.get(url, {"target": first.pk}).json()
        self.assertEqual((body["base"], body["referring_pages"]["counts"]["no_baseline"]), (None, 2))
        self.assertIsNone(viewer.get(url, {"target": alias.pk}).json()["base"])
        # Two different targets, bad parameters: 400.
        for params in ({"base": alias.pk, "target": second.pk}, {}, {"base": first.pk}, {"target": "x"},
                       {"target": second.pk, "base": second.pk}, {"target": second.pk, "extra": 1},
                       {"target": [first.pk, second.pk]}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        # Another project's snapshot and unknown ids: 404; outsiders and anonymous users are refused.
        for params in ({"target": foreign.pk}, {"base": foreign.pk, "target": second.pk}, {"target": 999999}):
            self.assertEqual(viewer.get(url, params).status_code, 404, params)
        outsider = self.client_for(get_user_model().objects.create_user("backlink-out@example.com", password="x-password"))
        self.assertEqual(outsider.get(url, {"target": second.pk}).status_code, 404)
        other_url = f"/api/organizations/{other_org.pk}/projects/{other.pk}/backlinks/compare/"
        self.assertEqual(viewer.get(other_url, {"target": foreign.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"target": second.pk}).status_code, 401)
        # A snapshot whose source is no longer current shows no rows here either (as its detail hides evidence).
        Project.objects.filter(pk=self.project.pk).update(canonical_origin="https://moved.example.com")
        self.assertEqual(viewer.get(url, {"target": second.pk}).status_code, 404)

    def test_own_site_rows_are_filtered_to_a_path_scope_by_target_url_and_default_scope_is_unchanged(self):
        paths = {"https://a.example.org/p": "/blog/post", "https://b.example.org/p": "/pricing",
                 "https://c.example.org/p": "/blog", "https://d.example.org/p": "/blogger"}
        first = self.snapshot("backlink-scope-01", "https://a.example.org/p", "https://b.example.org/p", paths=paths)
        second = self.snapshot("backlink-scope-02", "https://b.example.org/p", "https://c.example.org/p",
                               "https://d.example.org/p", paths=paths)
        viewer_user = get_user_model().objects.create_user("backlink-scope-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user, role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/"
        detail, compare = f"{base}jobs/{second.pk}/", f"{base}compare/"

        # Default scope: no scope key, every stored row, byte-identical to the stored output.
        body = viewer.get(detail).json()
        self.assertNotIn("scope", body["job"])
        self.assertEqual(body["job"]["evidence"], JobRun.objects.get(pk=second.pk).output)
        self.assertNotIn("scope", viewer.get(compare, {"target": second.pk}).json())

        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={"scope_mode": "path", "scope_path": "/blog"})
        job = viewer.get(detail).json()["job"]
        evidence = job["evidence"]
        # /blog and /blog/post are in scope; /pricing and /blogger are not. Counted rows are stored sample rows.
        self.assertEqual([row["url_from"] for row in evidence["rows"]], ["https://c.example.org/p"])
        self.assertEqual(evidence["referring_hosts"], [{"hostname": "c.example.org", "retained_rows": 1}])
        self.assertEqual([group["retained_rows"] for group in evidence["anchors"]], [1])
        self.assertEqual((job["scope"]["applied"], job["scope"]["rows_outside_scope"], job["scope"]["state"], job["scope"]["mode"]),
                         (True, 2, "valid", "path"))
        self.assertIn("rows", job["scope"]["applies_to"])
        self.assertIn("provider_reported_total", job["scope"]["property_wide"])
        stored = JobRun.objects.get(pk=second.pk).output
        self.assertEqual(evidence["provider_reported_total"], stored["provider_reported_total"])
        self.assertEqual(len(stored["rows"]), 3)  # Stored evidence is never changed.

        body = viewer.get(compare, {"target": second.pk, "base": first.pk}).json()
        self.assertEqual({row["key"]: row["state"] for row in body["referring_pages"]["rows"]},
                         {"https://a.example.org/p": "left", "https://c.example.org/p": "entered"})
        self.assertEqual((body["target"]["retained_rows"], body["base"]["retained_rows"]), (1, 1))
        self.assertEqual((body["scope"]["applied"], body["scope"]["rows_outside_scope"]), (True, 3))

        # An invalid stored scope fails closed: rows withheld, never served unfiltered.
        with patch("tenancy.project_scope.ProjectScope.for_project", side_effect=ValidationError("bad")):
            job = viewer.get(detail).json()["job"]
        self.assertEqual(job["evidence"]["rows"], [])
        self.assertEqual(job["scope"]["state"], "invalid_scope_rows_withheld")

    def test_competitor_samples_are_never_scope_filtered(self):
        ProjectConfiguration.objects.update_or_create(project=self.project, defaults={"scope_mode": "path", "scope_path": "/blog"})
        self.assertEqual(scoped_sample(SimpleNamespace(input_snapshot={"scope": "competitor"}), {"rows": [{"url_to": "https://x.example/p"}]},
                                       SourceScope(self.project)), {"rows": [{"url_to": "https://x.example/p"}]})
        self.assertIsNone(scope_block(SimpleNamespace(input_snapshot={"scope": "competitor"}), SourceScope(self.project)))
