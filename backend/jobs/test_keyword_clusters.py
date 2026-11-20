import random
from datetime import timedelta
from unittest.mock import patch

from decimal import Decimal

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import keyword_discovery
from .keyword_clusters import METHOD, _present, _ranked, cluster_market, identity, latest_samples, metrics_index
from .models import JobRun, JobStatus, TrackedKeyword
from .rank_metrics import volume_key

MARKET = {"location_code": 2840, "language_code": "en", "device": "desktop"}
ORIGINS = {"https://mine.example.com"}


def serp(query, urls, *, at="2026-11-10T06:00:00+00:00", **market):
    dimensions = {"engine": "google", "query": query, **{**MARKET, **market}, "origin": "https://mine.example.com"}
    return {"dimensions": dimensions, "observed_at": at,
            "rows": [{"rank_group": rank, "rank_absolute": rank, "url": url, "domain": "x.example", "feature": "organic",
                      "matches_origin": False} for rank, url in enumerate(urls, 1)]}


def pages(*names):
    return [f"https://site{name}.example.com/p" for name in names]


def samples(outputs):
    found, skipped = latest_samples(list(enumerate(outputs, 1)), ORIGINS)
    return list(found.values()), skipped


def names(clusters):
    return [[member["keyword"] for member in cluster["members"]] for cluster in clusters]


class KeywordClusterPureTests(SimpleTestCase):
    def test_page_identity_matches_same_page_rules(self):
        self.assertEqual(identity("HTTPS://Shop.Example.com"), identity("https://shop.example.com/"))
        self.assertNotEqual(identity("https://shop.example.com/a?x=1"), identity("https://shop.example.com/a"))
        self.assertNotEqual(identity("http://shop.example.com/a"), identity("https://shop.example.com/a"))
        self.assertNotEqual(identity("https://shop.example.com/a/"), identity("https://shop.example.com/a"))
        self.assertEqual([identity(value) for value in (None, 5, "", "no-scheme/path")], [None] * 4)

    def test_hub_clusters_do_not_chain_and_members_share_enough_with_the_hub(self):
        # The chain a~b~c~d (3 shared pages per link): connected components would make one cluster of four.
        found, _ = samples([serp("a", pages(1, 2, 3)), serp("b", pages(1, 2, 3, 4, 5, 6)),
                            serp("c", pages(4, 5, 6, 7, 8, 9)), serp("d", pages(7, 8, 9))])
        clusters, too_few = cluster_market(found, 3)
        self.assertEqual(too_few, [])
        self.assertEqual(names(clusters), [["b", "a", "c"], ["d"]])
        top = clusters[0]
        self.assertEqual(top["hub"], {"keyword": "b"})
        self.assertEqual([(m["is_hub"], m["shared_with_hub"]) for m in top["members"]],
                         [(True, 6), (False, 3), (False, 3)])
        self.assertEqual([(url["keywords"], url["own"]) for url in top["common_urls"]], [(2, False)] * 6)
        self.assertEqual(top["common_urls_total"], 6)
        self.assertTrue(clusters[1]["singleton"] and clusters[1]["common_urls"] == [])
        self.assertEqual(len({cluster["cluster_id"] for cluster in clusters}), 2)

    def test_threshold_and_serps_too_short_to_relate(self):
        found, _ = samples([serp("a", pages(1, 2, 3)), serp("b", pages(1, 2, 9)), serp("short", pages(1, 2))])
        clusters, too_few = cluster_market(found, 3)
        self.assertEqual([sample["keyword"] for sample in too_few], ["short"])
        self.assertEqual([cluster["size"] for cluster in clusters], [1, 1])  # a and b share 2 < 3
        clusters, too_few = cluster_market(found, 2)
        self.assertEqual(([cluster["size"] for cluster in clusters], too_few), ([3], []))
        self.assertEqual(names(clusters), [["a", "b", "short"]])

    def test_result_does_not_depend_on_input_order(self):
        outputs = [serp(f"k{n}", pages(*range(n, n + 4))) for n in range(1, 9)] + [serp("Z", pages(3, 4, 5, 6))]
        expected = None
        for seed in range(5):
            shuffled = outputs[:]
            random.Random(seed).shuffle(shuffled)
            found, _ = latest_samples([(index, item) for index, item in enumerate(shuffled, 100)], ORIGINS)
            # Job ids differ per shuffle; keywords are distinct, so only the keyword tie-break decides.
            clusters, _ = cluster_market(list(found.values()), 3)
            if expected is None:
                expected = clusters
            self.assertEqual(clusters, expected)
        self.assertTrue(any(not cluster["singleton"] for cluster in expected))

    def test_newest_stored_serp_per_keyword_and_market_wins_and_markets_stay_apart(self):
        found, skipped = samples([
            serp("Shoes", pages(1, 2, 3), at="2026-11-01T06:00:00+00:00"),
            serp("shoes", pages(4, 5, 6), at="2026-11-09T06:00:00+00:00"),
            serp("shoes", pages(1, 2, 3), at="2026-11-09T06:00:00+00:00", device="mobile"),
            {"dimensions": {}, "observed_at": "x", "rows": []}, {"rows": "bad"}])
        self.assertEqual(skipped, 2)
        by_market = {sample["market"]: sample for sample in found}
        self.assertEqual(set(by_market[(2840, "en", "desktop")]["urls"]), set(map(identity, pages(4, 5, 6))))
        self.assertEqual(len(found), 2)  # the desktop and mobile copies are two samples in two markets
        # Two keywords with the same text in different markets are never compared with each other.
        clusters, _ = cluster_market([by_market[(2840, "en", "desktop")]], 3)
        self.assertEqual(names(clusters), [["shoes"]])

    def test_own_pages_and_duplicate_results(self):
        mine = "https://mine.example.com/guide"
        found, _ = samples([serp("a", [mine, mine, *pages(1, 2)]), serp("b", [mine, *pages(1, 2)])])
        clusters, _ = cluster_market(found, 3)
        self.assertEqual(len(clusters), 1)
        member = clusters[0]["members"][0]
        self.assertEqual((member["results"], member["ranks_in_top_10"]), (3, True))
        self.assertIn({"url": mine, "keywords": 2, "own": True}, clusters[0]["common_urls"])


def discovery(rows, *, at="2026-11-01T00:00:00+00:00"):
    return {"method": keyword_discovery.METHOD, "collected_at": at,
            "dimensions": {"engine": "google", "seed": "x", "location_code": 2840, "language_code": "en",
                           "origin": "https://mine.example.com"},
            "rows": [{"keyword": text, "search_volume": volume, "keyword_difficulty": level, "cpc_usd": cpc}
                     for text, volume, level, cpc in rows]}


class KeywordClusterMetricsTests(SimpleTestCase):
    def test_provider_index_keeps_the_newest_row_and_reads_bad_figures_as_unknown(self):
        index = metrics_index([
            (9, discovery([("A", 100, 20, "1.50"), ("bad", True, -1, "abc"), ("big", 10**13, 101, "-1")])),
            (8, {"method": "other", "rows": []}),
            (7, {"method": keyword_discovery.METHOD}),
            (6, discovery([("a", 999, 99, "9.00"), ("old only", 5, 1, "0.10")], at="2026-10-01T00:00:00+00:00"))])
        fact = index[volume_key("a", 2840, "en")]
        self.assertEqual((fact["search_volume"], fact["keyword_difficulty"], fact["cpc_usd"], fact["job_id"]),
                         (100, 20, Decimal("1.50"), 9))
        self.assertEqual(fact["collected_at"], "2026-11-01T00:00:00+00:00")
        for key in ("bad", "big"):
            self.assertEqual({name: index[volume_key(key, 2840, "en")][name]
                              for name in ("search_volume", "keyword_difficulty", "cpc_usd")},
                             {"search_volume": None, "keyword_difficulty": None, "cpc_usd": None})
        self.assertEqual(index[volume_key("old only", 2840, "en")]["job_id"], 6)
        self.assertNotIn(volume_key("a", 2840, "de"), index)

    def clusters(self, rate1=Decimal("0.5")):
        found, _ = samples([serp("a", pages(1, 2, 3)), serp("b", pages(1, 2, 3, 4, 5, 6)),
                            serp("c", pages(4, 5, 6)), serp("d", pages(7, 8, 9))])
        facts = metrics_index([(1, discovery([("a", 100, 20, "1.50"), ("b", 300, 40, "2.00"),
                                              ("d", 1000, None, "0.10")]))])
        clusters, _ = cluster_market(found, 3, facts, rate1, "ctr_table_missing")
        return clusters

    def test_cluster_metrics_formulas_and_unknowns(self):
        by_hub = {cluster["hub"]["keyword"]: cluster for cluster in _ranked(self.clusters(), None)}
        self.assertEqual(set(by_hub), {"b", "d"})
        metrics = by_hub["b"]["metrics"]
        # a, b, c: c has no provider row, so it is unknown and adds nothing; volume_total = 100 + 300.
        self.assertEqual((metrics["members"], metrics["members_with_volume"], metrics["volume_total"]), (3, 2, 400))
        self.assertEqual(metrics["difficulty"], {"hub": 40, "max": 40, "volume_weighted_mean": "35.0"})  # (2000+12000)/400
        self.assertEqual((metrics["cpc_usd_max"], metrics["traffic_potential"], metrics["commercial_value_usd"]),
                         ("2.00", "200.0", "750.00"))  # 0.5 x 400; 100 x 1.50 + 300 x 2.00
        self.assertEqual(by_hub["b"]["score"], None)
        members = {member["keyword"]: member for member in by_hub["b"]["members"]}
        self.assertEqual((members["c"]["search_volume"], members["c"]["keyword_difficulty"], members["c"]["cpc_usd"]),
                         (None, None, None))
        self.assertEqual((members["a"]["search_volume"], members["a"]["cpc_usd"], members["a"]["provider_collected_at"]),
                         (100, "1.50", "2026-11-01T00:00:00+00:00"))
        single = by_hub["d"]["metrics"]
        self.assertEqual(single["difficulty"], {"hub": None, "max": None, "volume_weighted_mean": None})
        self.assertEqual((single["volume_total"], single["traffic_potential"], single["commercial_value_usd"]),
                         (1000, "500.0", "100.00"))
        self.assertTrue(single["provider_estimate"])

    def test_traffic_potential_needs_a_ctr_table_and_volumes(self):
        clusters = _ranked(self.clusters(rate1=None), None)
        for cluster in clusters:
            self.assertEqual((cluster["metrics"]["traffic_potential"], cluster["metrics"]["traffic_potential_reason"]),
                             (None, "ctr_table_missing"))
        found, _ = samples([serp("z", pages(1, 2, 3))])
        [lone], _ = cluster_market(found, 3, {}, Decimal("0.5"), "ctr_table_missing")
        metrics = _present(lone["metrics"])
        self.assertEqual((metrics["traffic_potential"], metrics["traffic_potential_reason"], metrics["volume_total"]),
                         (None, "no_volumes", None))

    def test_presets_reorder_clusters_and_unscored_come_last(self):
        def order(preset):
            ranked = _ranked(self.clusters(), preset)
            return [(cluster["hub"]["keyword"], cluster["score"]) for cluster in ranked]
        self.assertEqual(order(None), [("b", None), ("d", None)])  # the C13.1 order: biggest cluster first
        self.assertEqual(order("volume"), [("d", "1000.0"), ("b", "400.0")])
        self.assertEqual(order("commercial"), [("b", "750.0"), ("d", "100.0")])
        # balanced = 200.0 x (100 - 35) / 100 = 130.0; d has no difficulty, so it is unscored and last.
        self.assertEqual(order("balanced"), [("b", "130.0"), ("d", None)])


class KeywordClusterApiTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = self.user("clusters@example.com")
        self.organization = create_organization(user=self.owner, name="Cluster org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Cluster project",
                                      canonical_origin="https://mine.example.com")
        self.url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/keyword-clusters/"

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def collect(self, project, actor, query, urls, *, status=JobStatus.SUCCEEDED, handler="collect_serp", **market):
        # `collect_serp` jobs are validated against the paid-request rules on create; the stored output is what
        # matters here, so the row is made with a fixture handler and relabelled.
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor,
                                    handler="rank_metrics_fixture", input_snapshot={"query": query},
                                    method_version="fixture")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        JobRun.objects.filter(pk=job.pk).update(
            handler=handler, output=serp(query, urls, at=(timezone.now() - timedelta(days=1)).isoformat(), **market))
        return job

    def test_viewer_reads_this_projects_clusters_only(self):
        self.collect(self.project, self.owner, "running shoes", pages(1, 2, 3, 4))
        self.collect(self.project, self.owner, "best running shoes", pages(1, 2, 3, 5))
        self.collect(self.project, self.owner, "trail shoes", pages(7, 8, 9, 10), device="mobile")
        self.collect(self.project, self.owner, "failed", pages(1, 2, 3, 4), status=JobStatus.FAILED)
        self.collect(self.project, self.owner, "other handler", pages(1, 2, 3, 4), handler="rank_metrics_fixture")
        TrackedKeyword.objects.create(project=self.project, keyword="never sampled", location_code=2840,
                                      language_code="en", device="desktop", created_by=self.owner)
        stranger = self.user("clusters-other@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other org"), user=stranger,
                               name="Other", canonical_origin="https://other.example.com")
        # Another project's job that names one of our keywords never joins our clusters.
        self.collect(other, stranger, "shoe sale", pages(1, 2, 3, 4))
        viewer_user = self.user("clusters-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)

        response = viewer.get(self.url)
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertEqual((body["project_id"], body["method"], body["min_shared"], body["device"]),
                         (self.project.pk, METHOD, 3, None))
        desktop, mobile = body["markets"]
        self.assertEqual((desktop["device"], mobile["device"]), ("desktop", "mobile"))
        self.assertEqual([member["keyword"] for member in desktop["clusters"][0]["members"]],
                         ["best running shoes", "running shoes"])
        self.assertEqual((desktop["keywords_sampled"], desktop["clusters_total"], desktop["multi_keyword_clusters"]),
                         (2, 1, 1))
        self.assertEqual(mobile["clusters"][0]["singleton"], True)
        self.assertEqual([item["keyword"] for item in body["not_sampled"]], ["never sampled"])
        self.assertEqual(body["sources"], {"jobs_scanned": 3, "jobs_scan_truncated": False,
                                           "jobs_skipped_malformed": 0, "provider_jobs_used": 0})
        self.assertTrue(body["methodology"]["rules"])
        self.assertEqual(viewer.get(self.url, {"min_shared": 4}).json()["markets"][0]["multi_keyword_clusters"], 0)
        only_mobile = viewer.get(self.url, {"device": "mobile"}).json()
        self.assertEqual([market["device"] for market in only_mobile["markets"]], ["mobile"])
        for bad in ({"min_shared": "0"}, {"min_shared": "11"}, {"min_shared": "x"}, {"device": "tablet"}, {"x": "1"}):
            self.assertEqual(viewer.get(self.url, bad).status_code, 400, bad)
        self.assertEqual(viewer.get(self.url + "?min_shared=3&min_shared=4").status_code, 400)
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(self.url).status_code, 404)
        self.assertEqual(Client().get(self.url).status_code, 401)
        theirs = outsider.get(f"/api/organizations/{other.organization_id}/projects/{other.pk}/keyword-clusters/")
        self.assertEqual([item["keyword"] for item in theirs.json()["markets"][0]["clusters"][0]["members"]],
                         ["shoe sale"])

    def discovery_job(self, project, actor, origin, rows, key):
        # Stored evidence of a past paid job: `save()` re-validates against a live provider review, so insert directly.
        [job] = JobRun.objects.bulk_create([JobRun(
            organization=project.organization, project=project, actor=actor, handler=keyword_discovery.HANDLER,
            method_version=keyword_discovery.METHOD, idempotency_key=key,
            input_snapshot={"engine": "google", "seed": "shoes", "location_code": 2840, "language_code": "en",
                            "origin": origin, "max_cost_usd": "0.05"},
            config_snapshot={"provider": "dataforseo", "configuration_id": 1, "revision": 1,
                             "estimated_task_cost_usd": "0.02", "limit": 20, "location_label": "US",
                             "language_label": "English", "review_reference": "fixture", "budget_month": "2026-11"})])
        output = discovery(rows)
        output["dimensions"]["origin"] = origin
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED, output=output)

    def test_metrics_use_only_this_projects_current_provider_rows_and_presets_validate(self):
        self.collect(self.project, self.owner, "running shoes", pages(1, 2, 3, 4))
        self.collect(self.project, self.owner, "best running shoes", pages(1, 2, 3, 5))
        viewer_user = self.user("clusters-metrics-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)

        body = viewer.get(self.url, {"preset": "volume"}).json()
        cluster = body["markets"][0]["clusters"][0]
        self.assertEqual((body["preset"], body["ctr_table_reason"], body["sources"]["provider_jobs_used"]),
                         ("volume", "ctr_table_missing", 0))
        self.assertEqual((cluster["metrics"]["volume_total"], cluster["metrics"]["traffic_potential_reason"],
                          cluster["score"]), (None, "ctr_table_missing", None))

        stranger = self.user("clusters-metrics-other@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other metrics org"), user=stranger,
                               name="Other", canonical_origin="https://other.example.com")
        self.discovery_job(self.project, self.owner, "https://mine.example.com",
                           [("running shoes", 1000, 50, "1.00"), ("best running shoes", 500, 30, "2.00")], "metrics-own")
        # Neither another project's job nor a job for an origin the project no longer owns ever counts.
        self.discovery_job(other, stranger, "https://other.example.com", [("running shoes", 777777, 1, "9.00")],
                           "metrics-other")
        self.discovery_job(self.project, self.owner, "https://old.example.com", [("running shoes", 999999, 2, "9.00")],
                           "metrics-old-origin")
        SerpConfiguration.objects.create(
            encrypted_credentials="v1:fixture", enabled=False, locations={"2840": "US"}, languages={"en": "English"},
            estimated_task_cost_usd=Decimal("0.01"), monthly_exposure_usd=Decimal("10"),
            reviewed_until=timezone.now() + timedelta(days=5),
            ctr_curve={"version": "fixture-1", "as_of": "2026-01-15", "source": "Synthetic test fixture",
                       "rates": {"1": "0.5", "2": "0.4", "3": "0.3", "4": "0.2", "5": "0.1",
                                 **{str(position): "0.05" for position in range(6, 11)}}})

        body = viewer.get(self.url, {"preset": "balanced"}).json()
        cluster = body["markets"][0]["clusters"][0]
        self.assertEqual((body["ctr_table_reason"], body["sources"]["provider_jobs_used"]), (None, 1))
        self.assertEqual(cluster["hub"]["keyword"], "best running shoes")
        self.assertEqual((cluster["metrics"]["volume_total"], cluster["metrics"]["traffic_potential"],
                          cluster["metrics"]["commercial_value_usd"], cluster["metrics"]["cpc_usd_max"]),
                         (1500, "750.0", "2000.00", "2.00"))
        self.assertEqual(cluster["metrics"]["difficulty"], {"hub": 30, "max": 50, "volume_weighted_mean": "43.3"})
        self.assertEqual(cluster["score"], "425.0")  # 750 x (100 - 43.33...) / 100
        self.assertEqual(viewer.get(self.url, {"preset": "volume"}).json()["markets"][0]["clusters"][0]["score"],
                         "1500.0")
        self.assertEqual(viewer.get(self.url).json()["markets"][0]["clusters"][0]["score"], None)
        for bad in ({"preset": "cheapest"}, {"preset": ""}):
            self.assertEqual(viewer.get(self.url, bad).status_code, 400, bad)
        self.assertEqual(viewer.get(self.url + "?preset=volume&preset=balanced").status_code, 400)
        theirs = self.client_for(stranger).get(
            f"/api/organizations/{other.organization_id}/projects/{other.pk}/keyword-clusters/")
        self.assertEqual(theirs.status_code, 200)
        self.assertEqual(theirs.json()["markets"], [])  # no stored SERP of their own, and ours never leak in
