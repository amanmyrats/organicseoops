import json
from datetime import datetime, timedelta
from decimal import Decimal

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from unittest.mock import patch

from django.test import Client, RequestFactory, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from integrations.serp_models import SerpConfiguration
from tenancy.closure import close_organization_locally
from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                              sweep_customer_artifact_versions)
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from tenancy.models import DomainAlias, SharedKeywordList

from .models import JobRun, JobStatus, RankObservation, RankTrackingCampaign, TrackedKeyword
from .rank_tracking import (MAX_KEYWORDS, _ai_overview_facts, add_keyword, campaign_summary, delete_keyword,
                            normalize_keyword, normalize_market, normalize_tags, period_start, record_observation,
                            request_key, run_due_campaigns, save_campaign)
from .serp import HANDLER, execute_observation, parse_observation, validate_input
from .tasks import schedule_due_task
from .usage import settle_usage


class RankTrackingInputTests(SimpleTestCase):
    def test_keywords_markets_and_tags_follow_the_serp_observation_rules(self):
        keyword = normalize_keyword("  red   running\tshoes ")
        self.assertEqual(keyword, "red running shoes")
        # A stored keyword is always a valid SERP observation query.
        validate_input({"engine": "google", "query": keyword, "location_code": 2840, "language_code": "en",
                        "device": "mobile", "origin": "https://rank.example.com", "max_cost_usd": "0.01"})
        self.assertEqual(normalize_keyword("ç" * 200), "ç" * 200)
        for bad in ("", "   ", "site:example.com", "a" * 201, "bad\x00word", "x\x7f", None, 5):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                normalize_keyword(bad)
        self.assertEqual(normalize_market(2840, "pt-BR", "desktop"), (2840, "pt-BR", "desktop"))
        for bad in ((True, "en", "desktop"), (0, "en", "desktop"), (10 ** 9, "en", "desktop"), ("2840", "en", "mobile"),
                    (2840, "EN", "mobile"), (2840, "english", "mobile"), (2840, "en", "tablet")):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                normalize_market(*bad)
        self.assertEqual(normalize_tags([" Brand ", "brand", "Top  pages", "BRAND"]), ["Brand", "Top pages"])
        self.assertEqual(normalize_tags([]), [])
        for bad in (["t"] * 11, [""], ["t" * 41], [3], "brand", None, ["a\x00b"]):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                normalize_tags(bad)


def serp_payload(keyword, items, device="mobile"):
    """A DataForSEO Live Advanced envelope. AI Overview items follow an assumed shape (docs not yet read)."""
    stamp = timezone.now().strftime("%Y-%m-%d %H:%M:%S +00:00")
    return {"status_code": 20000, "cost": 0.002, "tasks": [{
        "id": "rank-task-0001", "status_code": 20000,
        "data": {"location_code": 2840, "language_code": "en", "device": device},
        "result": [{"keyword": keyword, "location_code": 2840, "language_code": "en", "datetime": stamp,
                    "items": items}]}]}


def organic(rank, url):
    return {"type": "organic", "rank_group": rank, "rank_absolute": rank + 1, "url": url}


class RankObservationParseTests(SimpleTestCase):
    """C03.3: the additive `ai_overview` facts never fail a paid observation (assumed provider shape)."""
    data = {"engine": "google", "query": "shoes", "location_code": 2840, "language_code": "en", "device": "mobile",
            "origin": "https://rank.example.com", "max_cost_usd": "0.01"}

    def ai(self, *items):
        return parse_observation(serp_payload("shoes", [*items, organic(1, "https://rank.example.com/a")]),
                                 self.data)["ai_overview"]

    def test_ai_overview_states_hosts_and_citations(self):
        self.assertIsNone(self.ai({"type": "featured_snippet"}))
        loaded = self.ai({"type": "ai_overview", "references": [
            {"url": "https://Rank.Example.com/guide", "domain": "ignored.example"}, {"domain": "Wiki.example.org"},
            {"url": "javascript:x", "domain": "fallback.example.net"}, {"url": "https://wiki.example.org/x"}],
            "items": [{"type": "ai_overview_element", "references": [{"url": "https://news.example.com/n"}]},
                      {"type": "ai_overview_element"}]})
        self.assertEqual(loaded, {"state": "loaded", "reference_hosts_truncated": False, "reference_hosts": [
            "fallback.example.net", "news.example.com", "rank.example.com", "wiki.example.org"]})
        self.assertEqual(self.ai({"type": "ai_overview", "asynchronous_ai_overview": True})["state"], "not_loaded")
        many = self.ai({"type": "ai_overview", "references": [{"domain": f"h{n:02d}.example.com"} for n in range(25)]})
        self.assertEqual((len(many["reference_hosts"]), many["reference_hosts_truncated"]), (20, True))
        # Shapes we have not seen are "unknown", never "not cited", and never fail the paid observation.
        for item in ({"type": "ai_overview"}, {"type": "ai_overview", "references": "x"},
                     {"type": "ai_overview", "references": [], "items": "x"},
                     {"type": "ai_overview", "items": [{"references": {"url": "https://a.example"}}]},
                     {"type": "ai_overview", "references": [["https://a.example"]]}):
            self.assertEqual(self.ai(item), {"state": "unknown", "reference_hosts": [],
                                             "reference_hosts_truncated": False}, item)
        two = self.ai({"type": "ai_overview", "references": []}, {"type": "ai_overview", "references": []})
        self.assertEqual(two["state"], "unknown")

        origins = {"https://rank.example.com", "https://www.rank.example.com"}
        facts = lambda ai, features=("organic",): _ai_overview_facts(
            {"features": list(features), **({} if ai == "legacy" else {"ai_overview": ai})}, origins)
        self.assertEqual(facts(loaded), ("present_loaded", True, ["rank.example.com"]))
        self.assertEqual(facts({**loaded, "reference_hosts": ["other.example"]}), ("present_loaded", False, []))
        self.assertEqual(facts({**many}), ("present_loaded", None, []))  # Truncated without us: unknown.
        self.assertEqual(facts(None), ("absent", None, []))
        self.assertEqual(facts({"state": "not_loaded", "reference_hosts": [], "reference_hosts_truncated": False}),
                         ("present_not_loaded", None, []))
        # Recorded before C03.3: presence from the features, citations unknown.
        self.assertEqual(facts("legacy", ["ai_overview", "organic"]), ("present_unknown", None, []))
        self.assertEqual(facts("legacy"), ("absent", None, []))


@override_settings(STORAGES=TEST_STORAGES)
class RankTrackingApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("rank-owner@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Rank org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Rank project",
                                      canonical_origin="https://rank.example.com")
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/"

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def send(self, client, url, data, method="post"):
        return getattr(client, method)(url, data=json.dumps(data), content_type="application/json",
                                       HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def delete(self, client, url):
        return client.delete(url, HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def member(self, email, role):
        user = get_user_model().objects.create_user(email, password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return self.client_for(user)

    def test_campaign_and_keywords_are_manager_saved_and_viewer_read(self):
        owner = self.client_for(self.owner)
        viewer = self.member("rank-viewer@example.com", MembershipRole.VIEWER)
        member = self.member("rank-member@example.com", MembershipRole.MEMBER)
        empty = viewer.get(self.base).json()
        self.assertEqual((empty["campaign"], empty["keywords"], empty["provider_available"], empty["markets"]),
                         (None, [], False, None))
        self.assertEqual(empty["limits"]["max_keywords"], MAX_KEYWORDS)
        self.assertEqual(empty["limits"]["cadences"], ["daily", "every_3_days", "weekly"])

        settings = {"cadence": "weekly", "monthly_budget_usd": "25.50", "enabled": False}
        self.assertEqual(self.send(viewer, self.base, settings).status_code, 403)
        self.assertEqual(self.send(member, self.base, settings).status_code, 403)
        for bad in ({**settings, "cadence": "hourly"}, {**settings, "monthly_budget_usd": 25},
                    {**settings, "monthly_budget_usd": "1000.01"}, {**settings, "monthly_budget_usd": "0"},
                    {**settings, "enabled": "yes"}, {**settings, "extra": 1}, {"cadence": "weekly"},
                    {**settings, "enabled": True}, {**settings, "enabled": True, "acknowledge_paid_requests": "yes"},
                    [settings]):
            self.assertEqual(self.send(owner, self.base, bad).status_code, 400, bad)
        self.assertFalse(RankTrackingCampaign.objects.exists())
        created = self.send(owner, self.base, settings)
        self.assertEqual(created.status_code, 201, created.content)
        campaign = created.json()["campaign"]
        self.assertEqual((campaign["cadence"], campaign["interval_days"], campaign["monthly_budget_usd"],
                          campaign["enabled"], campaign["enabled_by"], campaign["created_by"]),
                         ("weekly", 7, "25.5", False, None, "you"))
        enabled = self.send(owner, self.base, {"cadence": "every_3_days", "monthly_budget_usd": "40", "enabled": True,
                                               "acknowledge_paid_requests": True})
        self.assertEqual(enabled.status_code, 200, enabled.content)
        stored = RankTrackingCampaign.objects.get(project=self.project)
        self.assertEqual((stored.cadence, stored.monthly_budget_usd, stored.enabled, stored.enabled_by_id),
                         ("every_3_days", Decimal("40"), True, self.owner.pk))
        self.assertEqual(viewer.get(self.base).json()["campaign"]["enabled_by"], "another_member")
        self.assertNotIn(self.owner.email.encode(), viewer.get(self.base).content)

        path = self.base + "keywords/"
        keyword = {"keyword": " Running  Shoes ", "location_code": 2840, "language_code": "en", "device": "mobile",
                   "tags": ["Brand", "brand"], "target_url": "https://rank.example.com/shoes"}
        self.assertEqual(self.send(viewer, path, keyword).status_code, 403)
        self.assertEqual(self.send(member, path, keyword).status_code, 403)
        for bad in ({**keyword, "keyword": "site:rank.example.com"}, {**keyword, "location_code": "2840"},
                    {**keyword, "device": "tablet"}, {**keyword, "tags": ["t"] * 11},
                    {**keyword, "target_url": "https://elsewhere.example.org/shoes"},
                    {**keyword, "target_url": "https://rank.example.com/shoes?utm=1"}, {**keyword, "extra": 1},
                    {"keyword": "shoes"}):
            self.assertEqual(self.send(owner, path, bad).status_code, 400, bad)
        added = self.send(owner, path, keyword)
        self.assertEqual(added.status_code, 201, added.content)
        row = added.json()["keyword"]
        self.assertEqual((row["keyword"], row["tags"], row["target_url"], row["market_supported"]),
                         ("Running Shoes", ["Brand"], "https://rank.example.com/shoes", None))
        self.assertEqual(self.send(owner, path, {**keyword, "keyword": "running shoes"}).status_code, 409)
        other_market = self.send(owner, path, {"keyword": "running shoes", "location_code": 2840,
                                               "language_code": "en", "device": "desktop"})
        self.assertEqual(other_market.status_code, 201)
        self.assertIsNone(other_market.json()["keyword"]["target_url"])

        # Markets are read against the operator-reviewed SERP configuration once one is enabled.
        SerpConfiguration.objects.create(encrypted_credentials="v1:fixture", enabled=True, locations={"2840": "US"},
                                         languages={"tr": "Turkish"}, estimated_task_cost_usd=Decimal("0.01"),
                                         monthly_exposure_usd=Decimal("10"),
                                         reviewed_until=timezone.now() + timedelta(days=5))
        listing = viewer.get(self.base).json()
        self.assertTrue(listing["provider_available"])
        self.assertEqual(listing["markets"], {"locations": {"2840": "US"}, "languages": {"tr": "Turkish"}})
        self.assertEqual([item["market_supported"] for item in listing["keywords"]], [False, False])

        own = f"{path}{row['keyword_id']}/"
        self.assertEqual(self.send(viewer, own, {"tags": []}, "patch").status_code, 403)
        self.assertEqual(self.send(owner, own, {"keyword": "boots"}, "patch").status_code, 400)
        self.assertEqual(self.send(owner, own, {}, "patch").status_code, 400)
        changed = self.send(owner, own, {"tags": ["Sale"], "target_url": None}, "patch")
        self.assertEqual(changed.status_code, 200, changed.content)
        self.assertEqual((changed.json()["keyword"]["tags"], changed.json()["keyword"]["target_url"]), (["Sale"], None))
        self.assertEqual(owner.get(own).status_code, 405)
        self.assertEqual(self.delete(member, own).status_code, 403)
        self.assertEqual(self.delete(owner, own).status_code, 200)
        self.assertEqual(self.delete(owner, own).status_code, 404)
        self.assertEqual(TrackedKeyword.objects.filter(project=self.project).count(), 1)

    def test_another_tenants_campaign_and_keywords_are_not_found(self):
        stranger = get_user_model().objects.create_user("rank-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other rank org"),
                               user=stranger, name="Other rank project", canonical_origin="https://rank.example.com")
        RankTrackingCampaign.objects.create(project=other, monthly_budget_usd=Decimal("5"), created_by=stranger)
        foreign = TrackedKeyword.objects.create(project=other, keyword="theirs", location_code=2840,
                                                language_code="en", device="desktop", created_by=stranger)
        owner = self.client_for(self.owner)
        listing = owner.get(self.base).json()
        self.assertEqual((listing["campaign"], listing["keywords"]), (None, []))
        foreign_path = f"{self.base}keywords/{foreign.pk}/"
        self.assertEqual(self.send(owner, foreign_path, {"tags": ["mine"]}, "patch").status_code, 404)
        self.assertEqual(self.delete(owner, foreign_path).status_code, 404)
        self.assertEqual(TrackedKeyword.objects.get(pk=foreign.pk).tags, [])
        # The same keyword and market in another project is not a duplicate here.
        same = self.send(owner, self.base + "keywords/", {"keyword": "theirs", "location_code": 2840,
                                                         "language_code": "en", "device": "desktop"})
        self.assertEqual(same.status_code, 201)
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(self.base).status_code, 404)
        self.assertEqual(self.send(outsider, self.base, {"cadence": "daily", "monthly_budget_usd": "1",
                                                         "enabled": False}).status_code, 404)
        own_path = f"{self.base}keywords/{same.json()['keyword']['keyword_id']}/"
        self.assertEqual(self.delete(outsider, own_path).status_code, 404)
        self.assertEqual(RankTrackingCampaign.objects.get(project=other).cadence, "weekly")

    def test_bulk_add_reports_each_row_under_the_cap_for_managers_of_this_project_only(self):
        """C03.6d1: one result per row; duplicates, invalid rows and the cap never fail the other rows."""
        stranger = get_user_model().objects.create_user("rank-bulk-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other bulk org"),
                               user=stranger, name="Other bulk project", canonical_origin="https://rank.example.com")
        TrackedKeyword.objects.create(project=other, keyword="theirs", location_code=2840, language_code="en",
                                      device="mobile", created_by=stranger)
        RankTrackingCampaign.objects.create(project=self.project, monthly_budget_usd=Decimal("5"),
                                            created_by=self.owner, next_run_at=timezone.now())
        owner = self.client_for(self.owner)
        path = self.base + "keywords/bulk/"
        self.assertEqual(owner.get(self.base).json()["limits"]["max_bulk_rows"], 100)
        row = lambda text, **extra: {"keyword": text, "location_code": 2840, "language_code": "en",
                                     "device": "mobile", **extra}
        rows = [row(" Shoes "), row("SHOES"), 5, row("site:rank.example.com"), row("boots", device="tablet"),
                row("boots", tags=["t"] * 11), row("boots", target_url="https://elsewhere.example.org/x"),
                row("boots", extra=1), row("theirs"),
                row("boots", tags=["Sale"], target_url="https://rank.example.com/boots"), row("socks"),
                row("shoes"), row("hats", target_url="https://["), row("a\ud800")]
        for member, role in (("rank-bulk-viewer@example.com", MembershipRole.VIEWER),
                             ("rank-bulk-member@example.com", MembershipRole.MEMBER)):
            self.assertEqual(self.send(self.member(member, role), path, {"keywords": rows}).status_code, 403)
        self.assertEqual(self.send(self.client_for(stranger), path, {"keywords": rows}).status_code, 404)
        for bad in ({"keywords": []}, {"keywords": [row("a")] * 101}, {"keywords": "shoes"},
                    {"keywords": [row("a")], "extra": 1}, [row("a")]):
            self.assertEqual(self.send(owner, path, bad).status_code, 400)
        self.assertFalse(TrackedKeyword.objects.filter(project=self.project).exists())

        with patch("jobs.rank_tracking.MAX_KEYWORDS", 3):
            response = self.send(owner, path, {"keywords": rows})
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual(data["counts"], {"added": 3, "duplicate": 2, "invalid": 8, "cap_reached": 1})
        self.assertEqual([(item["index"], item["status"], item["reason"]) for item in data["results"]], [
            (0, "added", None), (1, "duplicate", None), (2, "invalid", "not_an_object"),
            (3, "invalid", "invalid_keyword"), (4, "invalid", "invalid_market"), (5, "invalid", "invalid_tags"),
            (6, "invalid", "invalid_target_url"), (7, "invalid", "unexpected_fields"), (8, "added", None),
            (9, "added", None), (10, "cap_reached", None),
            # Already tracked reads as a duplicate even at the cap; a malformed URL or unstorable text is one bad row.
            (11, "duplicate", None), (12, "invalid", "invalid_target_url"), (13, "invalid", "invalid_keyword")])
        boots = data["results"][9]["keyword"]
        self.assertEqual((data["results"][0]["keyword"]["keyword"], boots["keyword"], boots["tags"],
                          boots["target_url"], boots["created_by"]),
                         ("Shoes", "boots", ["Sale"], "https://rank.example.com/boots", "you"))
        self.assertNotIn(b"site:", response.content)  # Invalid rows are reported by index, never echoed.
        self.assertEqual(sorted(TrackedKeyword.objects.filter(project=self.project).values_list("keyword", flat=True)),
                         ["Shoes", "boots", "theirs"])
        self.assertEqual(TrackedKeyword.objects.filter(project=other).count(), 1)
        self.assertIsNone(RankTrackingCampaign.objects.get(project=self.project).next_run_at)
        # Re-sending reads as duplicates, never a failure.
        again = self.send(owner, path, {"keywords": [row("shoes"), row("Theirs")]}).json()
        self.assertEqual(again["counts"], {"added": 0, "duplicate": 2, "invalid": 0, "cap_reached": 0})

    def test_apply_shared_keyword_list_tracks_each_keyword_for_managers_of_this_project_only(self):
        """C17.2b: the list is the organization's, the market is chosen in the request, the bulk-add rules apply."""
        stranger = get_user_model().objects.create_user("rank-list-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other list org")
        other_project = create_project(organization=other_org, user=stranger, name="Other list project",
                                      canonical_origin="https://rank.example.com")
        foreign_list = SharedKeywordList.objects.create(organization=other_org, name="Foreign", keywords=["theirs"])
        shared = SharedKeywordList.objects.create(organization=self.organization, name="Core",
                                                  keywords=["Shoes", "boots", "socks"])
        big = SharedKeywordList.objects.create(organization=self.organization, name="Big",
                                               keywords=[f"keyword {number}" for number in range(150)])
        empty = SharedKeywordList.objects.create(organization=self.organization, name="Empty", keywords=[])
        TrackedKeyword.objects.create(project=self.project, keyword="BOOTS", location_code=2840, language_code="en",
                                      device="mobile", created_by=self.owner)
        owner = self.client_for(self.owner)
        path = self.base + "apply-keyword-list/"
        market = {"location_code": 2840, "language_code": "en", "device": "mobile"}
        body = {"list_id": shared.pk, **market}
        for email, role in (("rank-list-viewer@example.com", MembershipRole.VIEWER),
                            ("rank-list-member@example.com", MembershipRole.MEMBER)):
            self.assertEqual(self.send(self.member(email, role), path, body).status_code, 403)
        # A stranger cannot reach the project; a list of another organization is never found.
        self.assertEqual(self.send(self.client_for(stranger), path, body).status_code, 404)
        self.assertEqual(self.send(owner, path, {**body, "list_id": foreign_list.pk}).status_code, 404)
        self.assertEqual(self.send(owner, path, {**body, "list_id": shared.pk + 1000}).status_code, 404)
        for bad in ({**body, "list_id": "1"}, {**body, "list_id": True}, {**body, "extra": 1}, {"list_id": shared.pk},
                    {**body, "device": "tablet"}, {**body, "tags": ["t"] * 11}, {**body, "list_id": empty.pk}, [body]):
            self.assertEqual(self.send(owner, path, bad).status_code, 400, bad)
        self.assertEqual(TrackedKeyword.objects.filter(project=self.project).count(), 1)

        response = self.send(owner, path, {**body, "tags": ["Core"]})
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        self.assertEqual((data["project_id"], data["list_id"], data["counts"]),
                         (self.project.pk, shared.pk, {"added": 2, "duplicate": 1, "invalid": 0, "cap_reached": 0}))
        self.assertEqual([(item["index"], item["keyword"], item["status"]) for item in data["results"]],
                         [(0, "Shoes", "added"), (1, "boots", "duplicate"), (2, "socks", "added")])
        added = TrackedKeyword.objects.filter(project=self.project, tags=["Core"])
        self.assertEqual(sorted(added.values_list("keyword", flat=True)), ["Shoes", "socks"])
        self.assertEqual(TrackedKeyword.objects.filter(project=other_project).count(), 0)
        # Re-applying reads as duplicates; the same keywords in another market are new rows.
        again = self.send(owner, path, body).json()
        self.assertEqual(again["counts"], {"added": 0, "duplicate": 3, "invalid": 0, "cap_reached": 0})
        desktop = self.send(owner, path, {**body, "device": "desktop"}).json()
        self.assertEqual(desktop["counts"]["added"], 3)

        # A list of more than one bulk chunk keeps its order and indexes, and the project cap applies mid-list.
        with patch("jobs.rank_tracking.MAX_KEYWORDS", 120):
            capped = self.send(owner, path, {"list_id": big.pk, **market}).json()
        self.assertEqual(capped["counts"], {"added": 114, "duplicate": 0, "invalid": 0, "cap_reached": 36})
        self.assertEqual([item["index"] for item in capped["results"]], list(range(150)))
        self.assertEqual((capped["results"][113]["status"], capped["results"][114]["status"]), ("added", "cap_reached"))

    def test_cost_preview_is_a_viewer_read_with_provider_estimates_and_never_saves(self):
        preview = self.base + "cost-preview/"
        viewer = self.member("preview-viewer@example.com", MembershipRole.VIEWER)
        self.assertEqual(Client().get(preview).status_code, 401)
        empty = viewer.get(preview)
        self.assertEqual(empty.status_code, 200, empty.content)
        empty = empty.json()
        # Without a provider, its numbers are unknown (null), never zero; our own facts are still served.
        self.assertEqual({key: empty[key] for key in (
            "provider_available", "cadence", "interval_days", "monthly_budget_usd", "keywords_total",
            "supported_keywords", "excluded_unsupported_keywords", "estimated_cost_per_request_usd",
            "requests_per_month", "estimated_monthly_cost_usd", "reserved_this_month_usd",
            "remaining_this_month_usd", "campaign_enabled")},
            {"provider_available": False, "cadence": "weekly", "interval_days": 7, "monthly_budget_usd": None,
             "keywords_total": 0, "supported_keywords": None, "excluded_unsupported_keywords": None,
             "estimated_cost_per_request_usd": None, "requests_per_month": None, "estimated_monthly_cost_usd": None,
             "reserved_this_month_usd": "0", "remaining_this_month_usd": None, "campaign_enabled": False})
        self.assertEqual(empty["platform_ceiling"], {"requests_per_tick": 1, "tick_seconds": 60,
                                                     "requests_per_day": 1440, "shared_by_all_projects": True})
        self.assertEqual(empty["formula"]["requests_per_month"], "supported_keywords × ceil(31 / interval_days)")

        month = timezone.now().strftime("%Y-%m")
        RankTrackingCampaign.objects.create(project=self.project, cadence="daily", monthly_budget_usd=Decimal("1"),
                                            created_by=self.owner, budget_month=month, reserved_usd=Decimal("0.3"))
        for keyword, location, language in (("shoes", 2840, "en"), ("boots", 2840, "en"), ("schuhe", 2276, "de")):
            TrackedKeyword.objects.create(project=self.project, keyword=keyword, location_code=location,
                                          language_code=language, device="mobile", created_by=self.owner)
        config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:fixture", enabled=True, locations={"2840": "US"}, languages={"en": "English"},
            estimated_task_cost_usd=Decimal("0.01"), monthly_exposure_usd=Decimal("10"),
            reserved_exposure_usd=Decimal("7.777"), budget_month=month,
            reviewed_until=timezone.now() + timedelta(days=5))
        stored = viewer.get(preview)
        self.assertEqual(stored.status_code, 200)
        # The operator's platform-wide exposure sums every tenant and is never served.
        self.assertNotIn(b"7.777", stored.content)
        stored = stored.json()
        self.assertEqual({key: stored[key] for key in (
            "provider_available", "cadence", "cadence_proposed", "budget_proposed", "monthly_budget_usd",
            "keywords_total", "supported_keywords", "excluded_unsupported_keywords", "estimated_cost_per_request_usd",
            "periods_per_month", "requests_per_month", "estimated_monthly_cost_usd", "requests_per_month_within_cap",
            "budget_month", "reserved_this_month_usd", "remaining_this_month_usd", "requests_remaining_this_month",
            "estimate_source")},
            {"provider_available": True, "cadence": "daily", "cadence_proposed": False, "budget_proposed": False,
             "monthly_budget_usd": "1", "keywords_total": 3, "supported_keywords": 2,
             "excluded_unsupported_keywords": 1, "estimated_cost_per_request_usd": "0.01", "periods_per_month": 31,
             "requests_per_month": 62, "estimated_monthly_cost_usd": "0.62", "requests_per_month_within_cap": 100,
             "budget_month": month, "reserved_this_month_usd": "0.3", "remaining_this_month_usd": "0.7",
             "requests_remaining_this_month": 70, "estimate_source": "provider_estimate"})

        # Proposed values are previewed, never saved; the remaining budget is never negative.
        owner = self.client_for(self.owner)
        proposed = owner.get(preview, {"cadence": "weekly", "monthly_budget_usd": "0.25"}).json()
        self.assertEqual((proposed["cadence_proposed"], proposed["budget_proposed"], proposed["periods_per_month"],
                          proposed["requests_per_month"], proposed["estimated_monthly_cost_usd"],
                          proposed["monthly_budget_usd"], proposed["remaining_this_month_usd"],
                          proposed["requests_remaining_this_month"]), (True, True, 5, 10, "0.1", "0.25", "0", 0))
        self.assertEqual(viewer.get(preview, {"cadence": "every_3_days"}).json()["requests_per_month"], 22)
        campaign = RankTrackingCampaign.objects.get(project=self.project)
        self.assertEqual((campaign.cadence, campaign.monthly_budget_usd, campaign.reserved_usd, campaign.enabled),
                         ("daily", Decimal("1"), Decimal("0.3"), False))
        RankTrackingCampaign.objects.filter(pk=campaign.pk).update(budget_month="2000-01")
        self.assertEqual(viewer.get(preview).json()["remaining_this_month_usd"], "1")

        for bad in ({"cadence": "hourly"}, {"monthly_budget_usd": "0"}, {"monthly_budget_usd": "1000.01"},
                    {"monthly_budget_usd": "abc"}, {"extra": "1"}, {"cadence": ["daily", "weekly"]}):
            self.assertEqual(viewer.get(preview, bad).status_code, 400, bad)
        self.assertEqual(self.send(owner, preview, {}).status_code, 405)

        # An expired operator review makes the provider numbers unknown again.
        SerpConfiguration.objects.filter(pk=config.pk).update(reviewed_until=timezone.now() - timedelta(minutes=1))
        lapsed = viewer.get(preview).json()
        self.assertEqual((lapsed["provider_available"], lapsed["supported_keywords"], lapsed["requests_per_month"],
                          lapsed["estimated_monthly_cost_usd"], lapsed["keywords_total"], lapsed["monthly_budget_usd"]),
                         (False, None, None, None, 3, "1"))

    def test_cost_preview_ignores_another_tenants_campaign_and_keywords(self):
        stranger = get_user_model().objects.create_user("preview-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other preview org"),
                               user=stranger, name="Other preview project", canonical_origin="https://rank.example.com")
        month = timezone.now().strftime("%Y-%m")
        RankTrackingCampaign.objects.create(project=other, cadence="daily", monthly_budget_usd=Decimal("5"),
                                            created_by=stranger, enabled=True, enabled_by=stranger,
                                            enabled_at=timezone.now(), budget_month=month, reserved_usd=Decimal("0.9"))
        for keyword in ("theirs", "also theirs"):
            TrackedKeyword.objects.create(project=other, keyword=keyword, location_code=2840, language_code="en",
                                          device="desktop", created_by=stranger)
        SerpConfiguration.objects.create(
            encrypted_credentials="v1:fixture", enabled=True, locations={"2840": "US"}, languages={"en": "English"},
            estimated_task_cost_usd=Decimal("0.01"), monthly_exposure_usd=Decimal("10"),
            reviewed_until=timezone.now() + timedelta(days=5))
        owner = self.client_for(self.owner)
        mine = owner.get(self.base + "cost-preview/").json()
        self.assertEqual((mine["project_id"], mine["keywords_total"], mine["supported_keywords"],
                          mine["requests_per_month"], mine["estimated_monthly_cost_usd"], mine["cadence"],
                          mine["monthly_budget_usd"], mine["reserved_this_month_usd"], mine["campaign_enabled"]),
                         (self.project.pk, 0, 0, 0, "0", "weekly", None, "0", False))
        foreign = f"/api/organizations/{other.organization_id}/projects/{other.pk}/rank-tracking/cost-preview/"
        self.assertEqual(owner.get(foreign).status_code, 404)
        # Our organization with their project id is not found either.
        self.assertEqual(owner.get(f"/api/organizations/{self.organization.pk}/projects/{other.pk}/"
                                   "rank-tracking/cost-preview/").status_code, 404)
        self.assertEqual(self.client_for(stranger).get(self.base + "cost-preview/").status_code, 404)

    def test_closed_organization_deletion_removes_campaign_and_keywords_only_for_that_tenant(self):
        stranger = get_user_model().objects.create_user("rank-keep@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Kept rank org"),
                               user=stranger, name="Kept rank project", canonical_origin="https://kept.example.com")
        for project, user in ((self.project, self.owner), (other, stranger)):
            RankTrackingCampaign.objects.create(project=project, monthly_budget_usd=Decimal("5"), created_by=user,
                                                enabled=True, enabled_by=user, enabled_at=timezone.now())
            TrackedKeyword.objects.create(project=project, keyword="shoes", location_code=2840, language_code="en",
                                          device="desktop", tags=["brand"], created_by=user)
        request = RequestFactory().post("/api/organizations/close/")
        request.user = self.owner
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            close_organization_locally(organization=self.organization, actor=self.owner, request=request)
        # Closing switches paid tracking off, so a reopened organization never resumes on the old acknowledgement.
        closed = RankTrackingCampaign.objects.get(project=self.project)
        self.assertEqual((closed.enabled, closed.stop_reason), (False, "organization_closed"))
        self.assertTrue(RankTrackingCampaign.objects.get(project=other).enabled)
        self.assertTrue(Organization.objects.get(pk=self.organization.pk).closed_at)
        run =sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        self.assertEqual(delete_customer_database_records(run=run).state, run.State.COMPLETE)
        self.assertFalse(RankTrackingCampaign.objects.filter(project_id=self.project.pk).exists())
        self.assertFalse(TrackedKeyword.objects.filter(project_id=self.project.pk).exists())
        self.assertEqual(RankTrackingCampaign.objects.filter(project=other).count(), 1)
        self.assertEqual(TrackedKeyword.objects.filter(project=other).count(), 1)


@override_settings(STORAGES=TEST_STORAGES)
class RankTrackingSchedulerTests(TransactionTestCase):
    """C03.2: the Beat tick queues paid observations only through `serp.queue_observation` (dispatch patched)."""

    def setUp(self):
        self.config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:fixture", enabled=True, locations={"2840": "United States"},
            languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.01"), monthly_exposure_usd=Decimal("10"),
            reviewed_until=timezone.now() + timedelta(days=20))
        self.owner, self.project = self.tenant("sched-owner@example.com", "https://sched.example.com")
        self.keywords = [self.track(self.project, self.owner, text) for text in ("shoes", "boots")]
        # Not in the operator-reviewed markets: never requested.
        TrackedKeyword.objects.create(project=self.project, keyword="schuhe", location_code=2276, language_code="de",
                                      device="desktop", created_by=self.owner)

    def tenant(self, email, origin, budget="1", cadence="daily"):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        project = create_project(organization=create_organization(user=user, name=f"{email} org"), user=user,
                                 name="Scheduled rank project", canonical_origin=origin)
        save_campaign(project=project, actor=user, cadence=cadence, monthly_budget_usd=budget, enabled=True,
                      acknowledge_paid_requests=True)
        return user, project

    def track(self, project, user, text):
        return TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", created_by=user)

    def tick(self, now=None):
        with patch("jobs.tasks.collect_serp_task.apply_async"):
            return run_due_campaigns(now=now)

    def finish(self):
        """Complete unfinished observations and settle their usage, as `serp._finish` does."""
        for job in JobRun.objects.filter(handler=HANDLER, status__in=[JobStatus.QUEUED, JobStatus.RUNNING]):
            JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED)
            settle_usage(job=job, actual_units=1)

    def campaign(self, project=None):
        return RankTrackingCampaign.objects.get(project=project or self.project)

    def test_one_request_per_tick_and_per_keyword_period_without_catch_up(self):
        now = timezone.now()
        start = period_start(now, "daily")
        self.assertEqual(self.tick(), 1)
        job = JobRun.objects.get(handler=HANDLER)
        self.assertEqual((job.project_id, job.actor_id, job.idempotency_key, job.schedule_id, job.scheduled_for),
                         (self.project.pk, self.owner.pk, request_key(self.keywords[0].pk, start), None, None))
        self.assertEqual(job.input_snapshot, {"engine": "google", "query": "shoes", "location_code": 2840,
                                              "language_code": "en", "device": "mobile",
                                              "origin": "https://sched.example.com", "max_cost_usd": "0.010000"})
        # The shared provider slot holds one unfinished paid request platform-wide.
        self.assertEqual(self.tick(), 0)
        self.finish()
        self.assertEqual(self.tick(), 1)
        self.finish()
        # Both supported keywords are done for this period; the unsupported market is never requested.
        self.assertEqual(self.tick(), 0)
        campaign = self.campaign()
        self.assertEqual((campaign.next_run_at, campaign.stop_reason, campaign.enabled),
                         (start + timedelta(days=1), "", True))
        self.assertEqual(reserved := campaign.reserved_usd, Decimal("0.02"))
        self.config.refresh_from_db()
        self.assertEqual(self.config.reserved_exposure_usd, reserved)
        self.assertEqual(self.tick(), 0)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 2)
        # A cadence change inside a period does not repeat keywords already requested in it.
        save_campaign(project=self.project, actor=self.owner, cadence="weekly", monthly_budget_usd="1", enabled=True,
                      acknowledge_paid_requests=True)
        self.assertEqual(self.tick(), 0)
        self.assertEqual(self.campaign().next_run_at, period_start(now, "weekly") + timedelta(days=7))
        save_campaign(project=self.project, actor=self.owner, cadence="daily", monthly_budget_usd="1", enabled=True,
                      acknowledge_paid_requests=True)

        # A week later: one request per keyword for the current period only, never one per missed day.
        later = now + timedelta(days=7)
        later_start = period_start(later, "daily")
        for _ in range(4):
            self.tick(later)
            self.finish()
        self.assertEqual(sorted(JobRun.objects.filter(handler=HANDLER).values_list("idempotency_key", flat=True)),
                         sorted([request_key(item.pk, day) for item in self.keywords for day in (start, later_start)]))
        self.assertEqual(self.tick(later), 0)
        # A keyword added to a drained campaign is collected in the current period.
        added = add_keyword(project=self.project, actor=self.owner, keyword="sandals", location_code=2840,
                            language_code="en", device="desktop")
        self.assertIsNone(self.campaign().next_run_at)
        self.assertEqual(self.tick(later), 1)
        self.assertEqual(JobRun.objects.order_by("-pk").first().idempotency_key, request_key(added.pk, later_start))

    def test_monthly_cap_and_platform_exposure_pause_without_disabling(self):
        save_campaign(project=self.project, actor=self.owner, cadence="daily", monthly_budget_usd="0.01",
                      enabled=True, acknowledge_paid_requests=True)
        self.assertEqual(self.tick(), 1)
        self.finish()
        self.assertEqual(self.tick(), 0)
        campaign = self.campaign()
        self.assertEqual((campaign.enabled, campaign.stop_reason, campaign.reserved_usd),
                         (True, "budget_cap_reached", Decimal("0.01")))
        self.assertEqual((campaign.next_run_at.day, campaign.next_run_at.hour), (1, 0))
        self.assertGreater(campaign.next_run_at, timezone.now())
        summary = campaign_summary(campaign, self.owner)
        self.assertEqual((summary["reserved_this_month_usd"], summary["stop_reason"], summary["monthly_budget_usd"]),
                         ("0.01", "budget_cap_reached", "0.01"))
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

        # Raising the cap resumes in the same period; the operator's platform exposure still bounds every request.
        save_campaign(project=self.project, actor=self.owner, cadence="daily", monthly_budget_usd="1",
                      enabled=True, acknowledge_paid_requests=True)
        SerpConfiguration.objects.filter(pk=self.config.pk).update(reserved_exposure_usd=Decimal("9.995"))
        self.assertEqual(self.tick(), 0)
        campaign = self.campaign()
        self.assertEqual((campaign.enabled, campaign.stop_reason, campaign.next_run_at), (True, "", None))
        SerpConfiguration.objects.filter(pk=self.config.pk).update(reserved_exposure_usd=Decimal("1"))
        self.assertEqual(self.tick(), 1)
        self.assertEqual(self.campaign().reserved_usd, Decimal("0.02"))

    def test_lost_actor_authority_disables_only_that_tenants_campaign(self):
        stranger, other = self.tenant("sched-other@example.com", "https://other-sched.example.com")
        theirs = self.track(other, stranger, "sandals")
        admin = get_user_model().objects.create_user("sched-admin@example.com", password="test-password")
        EmailAddress.objects.create(user=admin, email=admin.email, verified=True, primary=True)
        membership = OrganizationMembership.objects.create(organization=self.project.organization, user=admin,
                                                           role=MembershipRole.ADMIN)
        save_campaign(project=self.project, actor=admin, cadence="daily", monthly_budget_usd="1", enabled=True,
                      acknowledge_paid_requests=True)
        membership.role = MembershipRole.VIEWER
        membership.save(update_fields=["role"])
        # The demoted acknowledging admin's campaign is switched off; the other tenant's campaign is served.
        # (Through the real one-minute Beat task, which runs the campaign scheduler last.)
        with patch("jobs.tasks.collect_serp_task.apply_async"):
            self.assertEqual(schedule_due_task(), 1)
        job = JobRun.objects.get(handler=HANDLER)
        self.assertEqual((job.project_id, job.actor_id, job.input_snapshot["query"],
                          job.input_snapshot["origin"], job.idempotency_key),
                         (other.pk, stranger.pk, "sandals", "https://other-sched.example.com",
                          request_key(theirs.pk, period_start(timezone.now(), "daily"))))
        mine = self.campaign()
        self.assertEqual((mine.enabled, mine.stop_reason), (False, "actor_or_origin_lost"))
        self.assertTrue(self.campaign(other).enabled)
        self.finish()

        # An unverified acknowledging manager queues nothing either.
        EmailAddress.objects.filter(user=stranger).update(verified=False)
        self.assertEqual(self.tick(), 0)
        self.assertEqual((self.campaign(other).enabled, self.campaign(other).stop_reason),
                         (False, "actor_or_origin_lost"))
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
        self.assertFalse(JobRun.objects.filter(project=self.project).exists())

    def execute(self, job, items):
        """Run the real `serp.execute_observation` with the paid transport and credentials patched."""
        def transport(*_args, checkpoint, before_send, **_kwargs):
            checkpoint()
            before_send()
            return serp_payload(job.input_snapshot["query"], items)
        with patch("jobs.serp.credentials", return_value=["login", "secret"]), \
                patch("jobs.serp.collect_serp", side_effect=transport):
            return execute_observation(job.pk)

    def test_succeeded_rank_job_becomes_an_observation_and_is_deleted_with_its_project(self):
        DomainAlias.objects.create(organization=self.project.organization, project=self.project,
                                   origin="https://www.sched.example.com")
        TrackedKeyword.objects.filter(pk=self.keywords[0].pk).update(target_url="https://sched.example.com/shoes")
        start = period_start(timezone.now(), "daily")
        self.assertEqual(self.tick(), 1)
        job = JobRun.objects.get(handler=HANDLER)
        items = [{"type": "ai_overview", "references": [{"url": "https://sched.example.com/guide"},
                                                        {"url": "https://rival.example.org/x"}]},
                 organic(1, "https://rival.example.org/shoes"), {"type": "people_also_ask"},
                 organic(2, "https://www.sched.example.com/shoes-sale"),
                 {**organic(4, "https://sched.example.com/shoes"), "title": " Shoes \n sale | Sched "},
                 organic(11, "https://deep.example.net/")]
        items[1] = {**items[1], "title": "Rival shoes"}
        self.assertTrue(self.execute(job, items))
        job.refresh_from_db()
        # The stored output only knows the canonical origin; the observation also counts the alias as ours.
        self.assertEqual([row["matches_origin"] for row in job.output["rows"]], [False, False, True])
        observation = RankObservation.objects.get(job=job)
        self.assertEqual((observation.project_id, observation.keyword_id, observation.period_start,
                          observation.method_version, observation.origin, observation.target_url),
                         (self.project.pk, self.keywords[0].pk, start.date(), "rank-observation-v1",
                          "https://sched.example.com", "https://sched.example.com/shoes"))
        self.assertEqual((observation.position, observation.rank_absolute, observation.landing_url),
                         (2, 3, "https://www.sched.example.com/shoes-sale"))
        self.assertEqual(observation.own_results, [
            {"rank_group": 2, "rank_absolute": 3, "url": "https://www.sched.example.com/shoes-sale"},
            {"rank_group": 4, "rank_absolute": 5, "url": "https://sched.example.com/shoes",
             "title": "Shoes sale | Sched"}])  # C27.1a: only our own results keep the shown title.
        self.assertEqual(observation.competitors, [{"rank_group": 1, "rank_absolute": 2,
                                                    "url": "https://rival.example.org/shoes",
                                                    "domain": "rival.example.org"}])
        self.assertEqual(observation.features, ["ai_overview", "organic", "people_also_ask"])
        self.assertEqual((observation.ai_overview, observation.ai_overview_cited, observation.ai_overview_cited_hosts),
                         ("present_loaded", True, ["sched.example.com"]))
        self.assertEqual(observation.observed_at, datetime.fromisoformat(job.output["observed_at"]))
        self.assertEqual(record_observation(job), observation)  # Idempotent.

        # Another tenant's job whose request key names our keyword (same text and market) never records into either
        # project, and recording never changes the paid job's outcome.
        stranger, other = self.tenant("observe-other@example.com", "https://observe-other.example.com")
        theirs = self.track(other, stranger, "boots")
        self.assertEqual(self.tick(), 1)
        forged = JobRun.objects.get(handler=HANDLER, status=JobStatus.QUEUED)
        self.assertEqual((forged.project_id, forged.input_snapshot["query"]), (other.pk, "boots"))
        JobRun.objects.filter(pk=forged.pk).update(idempotency_key=request_key(self.keywords[1].pk, start))
        self.assertTrue(self.execute(forged, [organic(1, "https://observe-other.example.com/boots")]))
        forged.refresh_from_db()
        self.assertEqual(forged.status, JobStatus.SUCCEEDED)
        self.assertIsNone(record_observation(forged))
        self.assertEqual(list(RankObservation.objects.values_list("job_id", flat=True)), [job.pk])

        # Closing and deleting the organization removes its observations with its keywords and jobs.
        request = RequestFactory().post("/api/organizations/close/")
        request.user = self.owner
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            close_organization_locally(organization=self.project.organization, actor=self.owner, request=request)
        run = sweep_customer_artifact_versions(
            run=prepare_customer_data_deletion(organization=self.project.organization))
        self.assertEqual(delete_customer_database_records(run=run).state, run.State.COMPLETE)
        self.assertFalse(RankObservation.objects.filter(project_id=self.project.pk).exists())
        self.assertFalse(JobRun.objects.filter(project_id=self.project.pk).exists())
        self.assertTrue(TrackedKeyword.objects.filter(pk=theirs.pk).exists())

    def test_keyword_deletion_removes_its_observations_and_keeps_the_job(self):
        self.assertEqual(self.tick(), 1)
        job = JobRun.objects.get(handler=HANDLER)
        self.assertTrue(self.execute(job, [{"type": "ai_overview", "asynchronous_ai_overview": True},
                                           organic(3, "https://rival.example.org/")]))
        observation = RankObservation.objects.get(job=job)
        # Not observed in the returned top 10 is not "unranked", and an unloaded AI Overview is not "not cited".
        self.assertEqual((observation.position, observation.landing_url, observation.own_results,
                          observation.ai_overview, observation.ai_overview_cited),
                         (None, "", [], "present_not_loaded", None))
        delete_keyword(project=self.project, actor=self.owner, keyword_id=self.keywords[0].pk)
        self.assertFalse(RankObservation.objects.exists())
        self.assertFalse(TrackedKeyword.objects.filter(pk=self.keywords[0].pk).exists())
        self.assertEqual(JobRun.objects.get(pk=job.pk).status, JobStatus.SUCCEEDED)
        self.assertIsNone(record_observation(job))
