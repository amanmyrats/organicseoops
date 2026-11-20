from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .backlink_changes import METHOD, host_state, lost_reason, sample_changes
from .backlink_index import execute_snapshot, queue_snapshot
from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .test_dataforseo_profiles import STAMP, envelope


class BacklinkChangesUnitTests(SimpleTestCase):
    def test_lost_reason_comes_only_from_the_stored_source_status(self):
        cases = {404: "source_page_gone", 410: "source_page_gone", 403: "source_page_error", 500: "source_page_error",
                 301: "source_page_redirected", 200: "link_not_found_on_source_page", None: "reason_not_reported"}
        for status, reason in cases.items():
            self.assertEqual(lost_reason({"source_status_code": status}), reason, status)
        self.assertEqual(lost_reason({"source_status_code": True}), "reason_not_reported")
        self.assertEqual(lost_reason({}), "reason_not_reported")

    def test_host_state_needs_reported_flags_and_never_reads_absence(self):
        lost, new, same, blank = ({"provider_is_lost": True}, {"provider_is_new": True, "provider_is_lost": False},
                                  {"provider_is_new": False, "provider_is_lost": False}, {})
        self.assertEqual(host_state([lost, lost])[0], "lost")
        self.assertEqual(host_state([new, new])[0], "new")
        self.assertEqual(host_state([new, lost])[0], "mixed")
        self.assertEqual(host_state([lost, same])[0], "mixed")
        self.assertEqual(host_state([same])[0], "unchanged")
        self.assertEqual(host_state([blank, blank])[0], "not_reported")
        self.assertEqual(host_state([new, blank]), ("mixed", 1, 0))

    def test_sample_changes_counts_rows_reasons_and_hosts(self):
        rows = [
            {"url_from": "https://a.example.org/1", "referring_host": "a.example.org", "provider_is_lost": True,
             "provider_is_new": False, "source_status_code": 404},
            {"url_from": "https://a.example.org/2", "referring_host": "a.example.org", "provider_is_lost": True,
             "provider_is_new": False, "source_status_code": None},
            {"url_from": "https://b.example.org/1", "referring_host": "b.example.org", "provider_is_lost": False,
             "provider_is_new": True},
            {"url_from": "https://c.example.org/1", "referring_host": "c.example.org", "provider_is_lost": None,
             "provider_is_new": None},
            {"url_from": "https://d.example.org/1", "referring_host": "d.example.org", "provider_is_lost": False,
             "provider_is_new": False},
        ]
        body = sample_changes({"rows": rows})
        self.assertEqual(body["method"], METHOD)
        self.assertEqual(body["counts"], {"rows": 5, "provider_new": 1, "provider_lost": 2, "flags_not_reported": 1})
        self.assertEqual(body["lost"]["reasons"]["source_page_gone"], 1)
        self.assertEqual(body["lost"]["reasons"]["reason_not_reported"], 1)
        self.assertEqual(sum(body["lost"]["reasons"].values()), 2)
        self.assertEqual({row["url_from"]: row["reason"] for row in body["lost"]["rows"]},
                         {"https://a.example.org/1": "source_page_gone", "https://a.example.org/2": "reason_not_reported"})
        self.assertEqual([row["url_from"] for row in body["new"]["rows"]], ["https://b.example.org/1"])
        self.assertEqual({row["hostname"]: row["state"] for row in body["referring_hosts"]["rows"]},
                         {"a.example.org": "lost", "b.example.org": "new", "c.example.org": "not_reported",
                          "d.example.org": "unchanged"})
        self.assertEqual(body["referring_hosts"]["counts"],
                         {"new": 1, "lost": 1, "mixed": 0, "unchanged": 1, "not_reported": 1})
        self.assertEqual(sample_changes({"rows": []})["counts"]["rows"], 0)


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkChangesApiTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job

    def snapshot(self, key, items, *, project=None, actor=None, origin="https://traffic.example.com"):
        project, actor = project or self.project, actor or self.owner
        host = origin.removeprefix("https://")
        data = {"scope": "project", "origin": origin, "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=project, actor=actor, data=data, revision=self.config.revision, request_key=key)
        echo = {"target": host, "mode": "as_is", "limit": 20, "offset": 0, "backlinks_status_type": "all",
                "include_subdomains": False, "exclude_internal_backlinks": True, "rank_scale": "one_thousand",
                "order_by": ["last_seen,desc"]}
        rows = [{"type": "backlink", "url_from": source, "url_to": f"https://{host}/guide", "item_type": "anchor",
                 "anchor": "Guide", "first_seen": STAMP, "last_seen": STAMP, "dofollow": True, **flags}
                for source, flags in items]
        payload = envelope(echo, {"target": host, "mode": "as_is", "total_count": len(rows), "items_count": len(rows),
                                  "items": rows})
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job, payload))
        return job

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_provider_new_and_lost_links_with_reasons_for_this_project_only(self):
        job = self.snapshot("backlink-changes-01", [
            ("https://a.example.org/p", {"is_lost": True, "is_new": False, "page_from_status_code": 404}),
            ("https://a.example.org/q", {"is_lost": True, "is_new": False, "page_from_status_code": 200}),
            ("https://b.example.org/p", {"is_lost": False, "is_new": True}),
            ("https://c.example.org/p", {"is_lost": False, "is_new": False}),
        ])
        stranger = get_user_model().objects.create_user("changes-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other changes org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-changes.example.com")
        foreign = self.snapshot("backlink-changes-02", [("https://a.example.org/p", {"is_lost": True})], project=other,
                                actor=stranger, origin="https://other-changes.example.com")
        viewer_user = get_user_model().objects.create_user("changes-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/changes/"

        response = viewer.get(url, {"target": job.pk})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        body = response.json()
        self.assertEqual((body["method"], body["target"]["job_id"], body["target"]["hostname"]),
                         (METHOD, job.pk, "traffic.example.com"))
        self.assertEqual(body["counts"], {"rows": 4, "provider_new": 1, "provider_lost": 2, "flags_not_reported": 0})
        self.assertEqual({row["url_from"]: row["reason"] for row in body["lost"]["rows"]},
                         {"https://a.example.org/p": "source_page_gone", "https://a.example.org/q": "link_not_found_on_source_page"})
        self.assertEqual([row["url_from"] for row in body["new"]["rows"]], ["https://b.example.org/p"])
        self.assertEqual({row["hostname"]: row["state"] for row in body["referring_hosts"]["rows"]},
                         {"a.example.org": "lost", "b.example.org": "new", "c.example.org": "unchanged"})
        self.assertEqual(body["absence_meaning"], "absence_from_sample_never_proves_unlinked_or_lost")
        for params in ({}, {"target": "x"}, {"target": [job.pk, job.pk]}, {"target": job.pk, "base": job.pk}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        for params in ({"target": foreign.pk}, {"target": 999999}):
            self.assertEqual(viewer.get(url, params).status_code, 404, params)
        outsider = self.client_for(get_user_model().objects.create_user("changes-out@example.com", password="x-password"))
        self.assertEqual(outsider.get(url, {"target": job.pk}).status_code, 404)
        other_url = f"/api/organizations/{other_org.pk}/projects/{other.pk}/backlinks/changes/"
        self.assertEqual(viewer.get(other_url, {"target": foreign.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"target": job.pk}).status_code, 401)
