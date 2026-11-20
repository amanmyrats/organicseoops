from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project, update_project_configuration

from .backlink_anchors import METHOD, anchor_profile, bucket_for
from .backlink_index import execute_snapshot, queue_snapshot
from .models import TrackedKeyword
from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .test_dataforseo_profiles import STAMP, envelope

CONTEXT = {"brand_aliases": ["Acme"], "own_hosts": ["www.acme.example"], "keywords": ["Blue Widgets", "widget repair"]}


def rows_for(*anchors):
    return [{"anchor": anchor, "anchor_truncated": False} for anchor in anchors]


class BacklinkAnchorUnitTests(SimpleTestCase):
    def test_bucket_priority_and_whole_word_matching(self):
        brands, hosts, keywords = ("acme",), frozenset({"acme.example"}), frozenset({"blue widgets"})
        cases = {None: "no_text", "   ": "no_text", 7: "no_text", "https://x.example/a": "url", "WWW.Other.example": "url",
                 "www.acme.example/pricing": "url", "acme.example": "url", "Acme Tools": "branded",
                 "acme buy now": "branded", "Blue  Widgets": "exact_match", "buy blue widgets": "commercial",
                 "En iyi fiyat": "commercial", "Click Here": "generic", "a laptop stand": "other",
                 "the top picks": "commercial"}
        for anchor, bucket in cases.items():
            self.assertEqual(bucket_for(anchor, brands=brands, hosts=hosts, keywords=keywords), bucket, anchor)

    def test_shares_flags_and_denominators(self):
        rows = rows_for(*["Acme Tools"] * 2, *["blue widgets"] * 4, *["buy blue widgets online"] * 2, "click here",
                        "A nice article", "https://x.example/a", None, "")
        body = anchor_profile(rows, **CONTEXT)
        self.assertEqual(body["method"], METHOD)
        self.assertEqual(body["counts"]["rows"], 13)
        self.assertEqual(body["counts"]["with_anchor_text"], 11)
        self.assertEqual({k: v for k, v in body["counts"].items() if k in ("no_text", "branded", "exact_match", "commercial",
                                                                         "generic", "other", "url")},
                         {"no_text": 2, "branded": 2, "exact_match": 4, "commercial": 2, "generic": 1, "other": 1, "url": 1})
        self.assertEqual(body["shares"]["exact_match"], {"rows": 4, "of": 11, "percent": 36.4})
        self.assertNotIn("no_text", body["shares"])
        self.assertEqual(body["state"], "flagged")
        self.assertEqual(body["flags"], ["exact_match_share_high", "money_anchor_share_high", "single_anchor_dominates"])
        self.assertEqual(body["top_repeated_anchors"][0], {"anchor": "blue widgets", "rows": 4, "of": 11, "percent": 36.4})
        self.assertEqual(body["thresholds"]["status"], "draft_pending_confirmation")

    def test_branded_urls_and_few_rows_are_never_all_clear_or_flagged(self):
        clean = anchor_profile(rows_for(*["Acme"] * 6, *["https://x.example"] * 3, "A nice article", "Another read"), **CONTEXT)
        self.assertEqual((clean["state"], clean["flags"]), ("no_flags", []))
        few = anchor_profile(rows_for(*["blue widgets"] * 9, None), **CONTEXT)
        self.assertEqual((few["state"], few["reason"], few["flags"]), ("not_evaluated", "too_few_rows_with_anchor_text", []))
        empty = anchor_profile([], **CONTEXT)
        self.assertEqual((empty["state"], empty["reason"], empty["shares"]["other"]["percent"]), ("not_evaluated", "no_rows", None))


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkAnchorApiTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job

    def snapshot(self, key, anchors, *, project=None, actor=None, origin="https://traffic.example.com"):
        project, actor = project or self.project, actor or self.owner
        host = origin.removeprefix("https://")
        data = {"scope": "project", "origin": origin, "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=project, actor=actor, data=data, revision=self.config.revision, request_key=key)
        echo = {"target": host, "mode": "as_is", "limit": 20, "offset": 0, "backlinks_status_type": "all",
                "include_subdomains": False, "exclude_internal_backlinks": True, "rank_scale": "one_thousand",
                "order_by": ["last_seen,desc"]}
        rows = [{"type": "backlink", "url_from": f"https://src{index}.example.org/p", "url_to": f"https://{host}/guide",
                 "item_type": "anchor", "anchor": anchor, "first_seen": STAMP, "last_seen": STAMP, "dofollow": True}
                for index, anchor in enumerate(anchors)]
        payload = envelope(echo, {"target": host, "mode": "as_is", "total_count": len(rows), "items_count": len(rows),
                                  "items": rows})
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job, payload))
        return job

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_anchor_flags_from_project_context_only(self):
        update_project_configuration(project=self.project, user=self.owner, expected_revision=0, changes={
            "target_country": "Turkey", "target_languages": ["en"], "brand_aliases": ["Acme"]})
        TrackedKeyword.objects.create(project=self.project, keyword="blue widgets", location_code=2840, language_code="en",
                                      device="desktop", created_by=self.owner)
        job = self.snapshot("backlink-anchors-01", [*["Acme Tools"] * 3, *["blue widgets"] * 3,
                                                    *["buy blue widgets online"] * 2, *["click here"] * 2,
                                                    "traffic.example.com", "A nice article"])
        stranger = get_user_model().objects.create_user("anchors-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other anchors org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-anchors.example.com")
        foreign = self.snapshot("backlink-anchors-02", ["x"], project=other, actor=stranger,
                                origin="https://other-anchors.example.com")
        viewer_user = get_user_model().objects.create_user("anchors-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/anchors/"

        response = viewer.get(url, {"target": job.pk})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        body = response.json()
        self.assertEqual((body["method"], body["target"]["job_id"], body["state"]), (METHOD, job.pk, "flagged"))
        self.assertEqual(body["counts"]["with_anchor_text"], 12)
        self.assertEqual({key: body["counts"][key] for key in ("branded", "exact_match", "commercial", "generic", "url", "other")},
                         {"branded": 3, "exact_match": 3, "commercial": 2, "generic": 2, "url": 1, "other": 1})
        self.assertEqual(body["flags"], ["exact_match_share_high", "money_anchor_share_high"])
        self.assertEqual(body["context"]["brand_aliases"], 1)
        for params in ({}, {"target": "x"}, {"target": [job.pk, job.pk]}, {"target": job.pk, "base": job.pk}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        for params in ({"target": foreign.pk}, {"target": 999999}):
            self.assertEqual(viewer.get(url, params).status_code, 404, params)
        outsider = self.client_for(get_user_model().objects.create_user("anchors-out@example.com", password="x-password"))
        self.assertEqual(outsider.get(url, {"target": job.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"target": job.pk}).status_code, 401)
