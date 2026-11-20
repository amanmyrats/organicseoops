from datetime import timedelta
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import DomainAlias, MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project, update_project_configuration

from .backlink_index import execute_snapshot, queue_snapshot
from .link_gap import MAX_PAGES, category_for, link_gap, sample_hosts
from .models import JobRun
from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .test_dataforseo_profiles import envelope, STAMP


def side(state="sampled", hosts=(), **extra):
    return {"state": state, "targets_total": 1, "targets_sampled": int(state == "sampled"), "job_ids": [1],
            "retained_rows": len(hosts), "hosts": {host: {"retained_rows": 1, "pages": [f"https://{host}/p"]} for host in hosts},
            **extra}


def source(domain, state="sampled", hosts=()):
    return {**side(state, hosts), "domain": domain, "sampleable": True, "has_more": True, "provider_reported_total": 900,
            "collected_at": "2026-11-17T00:00:00+00:00"}


def run(own, sources, **extra):
    selected = [item["domain"] for item in sources]
    return link_gap(own, sources, own_sites={"mine.example"}, selected=selected, defaulted=True,
                    configured_total=extra.pop("configured_total", len(selected)))


class LinkGapComputeTests(SimpleTestCase):
    def test_categories_partition_by_presence_and_matches(self):
        self.assertEqual([category_for(False, 2, 2), category_for(False, 1, 2), category_for(True, 2, 2),
                          category_for(True, 1, 2), category_for(True, 0, 2), category_for(False, 1, 1),
                          category_for(True, 1, 1), category_for(True, 0, 1)],
                         ["best", "weak", "shared", "strong", "unique", "best", "shared", "unique"])

    def test_rows_matches_exclusions_and_competitors_without_a_sample(self):
        own = side(hosts=["a.example", "b.example", "shared.example", "mine.example", "rival.example"])
        data = run(own, [source("rival.example", hosts=["shared.example", "b.example", "c.example", "d.example"]),
                         source("second.example", hosts=["shared.example", "c.example", "e.example", "mine.example"]),
                         source("third.example", "no_sample"), source("fourth.example", "stale")])
        self.assertEqual((data["method"], data["reason"], data["sampled_competitors"], data["excluded_sites"]),
                         ("backlink-sample-link-gap-v1", None, 2, 2))
        # Our own sites and the selected competitors are never referring sites.
        self.assertEqual([(row["host"], row["category"], row["matches"], row["you"]) for row in data["rows"]],
                         [("c.example", "best", 2, False), ("d.example", "weak", 1, False), ("e.example", "weak", 1, False),
                          ("b.example", "strong", 1, True), ("shared.example", "shared", 2, True),
                          ("a.example", "unique", 0, True)])
        self.assertEqual(data["counts"], {"best": 1, "weak": 2, "strong": 1, "shared": 1, "unique": 1})
        self.assertEqual(data["missing_by_matches"], {"1": 2, "2": 1})
        # A competitor without a usable sample is listed, never read as "does not link", and out of the all-test.
        row = data["rows"][0]
        self.assertEqual([(item["domain"], item["linked"]) for item in row["competitors"]],
                         [("rival.example", True), ("second.example", True), ("third.example", None),
                          ("fourth.example", None)])
        self.assertEqual(row["competitors"][0]["pages"], ["https://c.example/p"])
        self.assertEqual([(item["domain"], item["state"]) for item in data["sources"]],
                         [("rival.example", "sampled"), ("second.example", "sampled"), ("third.example", "no_sample"),
                          ("fourth.example", "stale")])
        self.assertTrue(all("hosts" not in item for item in data["sources"]))
        self.assertEqual(data["own"], {"state": "sampled", "targets_total": 1, "targets_sampled": 1, "job_ids": [1],
                                       "retained_rows": 5})

    def test_every_unavailable_state_has_a_reason_and_no_rows(self):
        mine, rival = side(hosts=["a.example"]), source("rival.example", hosts=["a.example", "c.example"])
        for own, sources, reason in ((mine, [], "no_configured_competitors"),
                                     (side("no_sample"), [rival], "no_own_sample"),
                                     (side("stale"), [rival], "no_own_sample"),
                                     (side("scope_invalid"), [rival], "own_scope_invalid"),
                                     (mine, [source("rival.example", "unavailable")], "no_competitor_samples")):
            with self.subTest(reason=reason):
                data = run(own, sources)
                self.assertEqual((data["reason"], data["rows"], sum(data["counts"].values()), data["missing_by_matches"]),
                                 (reason, [], 0, {}))
        # An empty but usable own sample is a real result: every competitor-only site is a gap, not an all-clear.
        data = run(side(hosts=[]), [rival])
        self.assertEqual((data["reason"], data["counts"]["best"]), (None, 2))

    def test_sample_rows_merge_www_and_keep_a_bounded_page_list(self):
        rows = [{"referring_host": "www.a.example", "url_from": f"https://www.a.example/{n}"} for n in range(5)]
        rows += [{"referring_host": "b.example", "url_from": "https://b.example/x"}, {"referring_host": "",
                                                                                      "url_from": "https://x/"}]
        hosts = sample_hosts({"rows": rows})
        self.assertEqual(sorted(hosts), ["a.example", "b.example"])
        self.assertEqual((hosts["a.example"]["retained_rows"], len(hosts["a.example"]["pages"])), (5, MAX_PAGES))


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class LinkGapApiTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp_profiles = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job

    def setUp(self):
        self.setUp_profiles()
        DomainAlias.objects.create(organization=self.organization, project=self.project, origin="https://alias.example.com")
        self.configuration = update_project_configuration(
            project=self.project, user=self.owner, expected_revision=0,
            changes={"competitor_origins": ["https://rival.example.org", "https://second.example.org",
                                            "https://www.third.example.org"]})
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/link-gap/"
        self.count = 0

    def snapshot(self, scope, origin, *sources, project=None, actor=None, paths=None):
        self.count += 1
        project, actor = project or self.project, actor or self.owner
        target = origin.removeprefix("https://")
        data = {"scope": scope, "origin": origin, "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}
        with patch("jobs.tasks.collect_backlink_index_task.apply_async"):
            job = queue_snapshot(project=project, actor=actor, data=data, revision=self.config.revision,
                                 request_key=f"link-gap-{self.count:04d}")
        items = [{"type": "backlink", "url_from": link, "url_to": f"https://{target}{(paths or {}).get(link, '/guide')}",
                  "item_type": "anchor", "anchor": "Guide", "first_seen": STAMP, "last_seen": STAMP, "is_lost": False,
                  "is_new": True, "dofollow": True} for link in sources]
        payload = envelope({"target": target, "mode": "as_is", "limit": 20, "offset": 0, "backlinks_status_type": "all",
                            "include_subdomains": False, "exclude_internal_backlinks": True, "rank_scale": "one_thousand",
                            "order_by": ["last_seen,desc"]},
                           {"target": target, "mode": "as_is", "total_count": 900, "items_count": len(items), "items": items})
        self.assertTrue(self.run_job(execute_snapshot, "backlink_index.collect_backlinks", job, payload))
        return job

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def view(self, client, **params):
        return client.get(self.url, params)

    def test_viewer_reads_this_projects_stored_samples_only_with_scope_stale_and_current_source_rules(self):
        paths = {"https://a.example.org/p": "/blog/a", "https://b.example.org/p": "/pricing",
                 "https://www.shared.example.org/p": "/blog"}
        own = self.snapshot("project", "https://traffic.example.com", "https://a.example.org/p", "https://b.example.org/p",
                            "https://www.shared.example.org/p", "https://second.example.org/x", paths=paths)
        alias = self.snapshot("project", "https://alias.example.com", "https://z.example.org/p")
        rival = self.snapshot("competitor", "https://rival.example.org", "https://shared.example.org/p",
                              "https://b.example.org/q", "https://c.example.org/p", "https://d.example.org/p")
        second = self.snapshot("competitor", "https://second.example.org", "https://shared.example.org/r",
                               "https://c.example.org/q", "https://e.example.org/p")
        stranger = get_user_model().objects.create_user("link-gap-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other link gap org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-links.example.com")
        self.snapshot("project", "https://other-links.example.com", "https://intruder.example.org/p", project=other,
                      actor=stranger)
        viewer_user = get_user_model().objects.create_user("link-gap-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user, role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        before = JobRun.objects.count()

        response = self.view(viewer)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        # The default is the first configured sites; the `www.`-only competitor cannot have an index sample.
        self.assertEqual((data["project_id"], data["reason"], data["competitors"]["selected"],
                          data["competitors"]["defaulted"], data["sampled_competitors"]),
                         (self.project.pk, None, ["rival.example.org", "second.example.org", "third.example.org"], True, 2))
        self.assertEqual([(item["domain"], item["state"], item["sampleable"], item["job_ids"], item["provider_reported_total"])
                          for item in data["sources"]],
                         [("rival.example.org", "sampled", True, [rival.pk], 900),
                          ("second.example.org", "sampled", True, [second.pk], 900),
                          ("third.example.org", "no_sample", False, [], None)])
        self.assertEqual((data["own"]["state"], data["own"]["job_ids"], data["own"]["targets_total"],
                          data["own"]["targets_sampled"]), ("sampled", sorted([own.pk, alias.pk]), 2, 2))
        # Our canonical-origin and alias samples are united; the selected competitor linking to us is dropped.
        self.assertEqual([(row["host"], row["category"], row["matches"]) for row in data["rows"]],
                         [("c.example.org", "best", 2), ("d.example.org", "weak", 1), ("e.example.org", "weak", 1),
                          ("b.example.org", "strong", 1), ("shared.example.org", "shared", 2),
                          ("a.example.org", "unique", 0), ("z.example.org", "unique", 0)])
        self.assertEqual(data["excluded_sites"], 1)
        # The picker's list is the configured sites in server form (a `www.` origin appears without it).
        self.assertEqual((data["competitors"]["configured"], len(data["competitors"]["configured"])),
                         (data["competitors"]["selected"], data["competitors"]["configured_total"]))
        self.assertNotIn(b"intruder.example.org", response.content)
        picked = self.view(viewer, competitor="www.second.example.org").json()
        self.assertEqual((picked["competitors"]["defaulted"], picked["counts"]["best"], picked["counts"]["weak"]),
                         (False, 2, 0))

        # Our side follows the project's page scope: rows outside /blog drop out of our sample.
        original = ProjectConfiguration.objects.filter(project=self.project).values("scope_mode", "scope_path").get()
        ProjectConfiguration.objects.filter(project=self.project).update(scope_mode="path", scope_path="/blog")
        scoped = self.view(viewer).json()
        self.assertEqual({row["host"]: row["category"] for row in scoped["rows"]},
                         {"c.example.org": "best", "d.example.org": "weak", "e.example.org": "weak",
                          "b.example.org": "weak", "shared.example.org": "shared", "a.example.org": "unique"})
        with patch("tenancy.project_scope.ProjectScope.for_project", side_effect=ValidationError("bad")):
            broken = self.view(viewer).json()
        self.assertEqual((broken["reason"], broken["own"]["state"], broken["rows"]), ("own_scope_invalid", "scope_invalid", []))
        ProjectConfiguration.objects.filter(project=self.project).update(**original)

        # A sample older than the window is listed as stale and left out of the comparison.
        stored = JobRun.objects.get(pk=rival.pk).output
        JobRun.objects.filter(pk=rival.pk).update(
            output={**stored, "collected_at": (timezone.now() - timedelta(days=120)).isoformat()})
        stale = self.view(viewer).json()
        self.assertEqual([(item["domain"], item["state"]) for item in stale["sources"]],
                         [("rival.example.org", "stale"), ("second.example.org", "sampled"), ("third.example.org", "no_sample")])
        self.assertEqual(stale["sampled_competitors"], 1)
        JobRun.objects.filter(pk=rival.pk).update(output=stored)

        for bad in ({"competitor": "unconfigured.example.org"}, {"competitor": "traffic.example.com"},
                    {"competitor": ["rival.example.org", "second.example.org", "third.example.org", "a.example", "b.example"]},
                    {"other": "1"}):
            self.assertEqual(self.view(viewer, **bad).status_code, 400, bad)
        self.assertEqual(self.view(self.client_for(stranger)).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        plain = Client()
        plain.force_login(viewer_user)
        self.assertEqual(plain.post(self.url).status_code, 405)
        theirs = self.client_for(stranger).get(
            f"/api/organizations/{other_org.pk}/projects/{other.pk}/backlinks/link-gap/").json()
        self.assertEqual((theirs["reason"], theirs["competitors"]["configured_total"]), ("no_configured_competitors", 0))
        self.assertNotIn("rival.example.org", str(theirs))
        self.assertEqual(JobRun.objects.count(), before)

        # A snapshot whose competitor source is no longer current shows no rows, as the snapshot detail hides its evidence.
        update_project_configuration(project=self.project, user=self.owner, expected_revision=self.configuration.revision,
                                     changes={"audience": "Changed after the snapshots"})
        moved = self.view(viewer).json()
        self.assertEqual((moved["reason"], [item["state"] for item in moved["sources"]], moved["rows"]),
                         ("no_competitor_samples", ["unavailable", "unavailable", "no_sample"], []))
