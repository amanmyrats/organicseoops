from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import DomainAlias, MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_crux_threshold_policy as crux_fixtures
from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .change_calendar import (CRUX_STATES, METHOD, NOT_INCLUDED, crux_events, group_days, month_window, pairs,
                              rank_events, referring_domain_events)
from .models import (CrawlPageSnapshot, CrawlRun, JobRun, JobStatus, PerformanceObservationSnapshot, RankObservation,
                     SiteHealthSnapshot, TechnicalDiagnosticsSnapshot, TrackedKeyword)
from . import test_backlink_compare as backlink_fixtures
from .site_health import METHOD_VERSION, compute_health


def at(day, hour=12):
    return datetime(2026, 10, 1, hour, tzinfo=UTC) + timedelta(days=day - 1)


class ChangeCalendarUnitTests(SimpleTestCase):
    def test_month_window_pairs_and_day_grouping(self):
        self.assertEqual(month_window("2026-12"), ("2026-12", datetime(2026, 12, 1, tzinfo=UTC),
                                                   datetime(2027, 1, 1, tzinfo=UTC)))
        self.assertEqual(month_window(None, now=at(9))[0], "2026-10")
        for bad in ("2026-13", "1999-01", "2026-1", "26-10", "2026-10-01", "２０２６-10", ""):
            with self.assertRaises(ValidationError, msg=bad):
                month_window(bad)
        start = at(1, 0)
        item = lambda name, when: SimpleNamespace(name=name, at=when)  # noqa: E731
        completed = lambda value: value.at  # noqa: E731
        # Newest first; the item after the oldest shown one is its base, even from the month before.
        items = [item("c", at(5)), item("b", at(3)), item("a", at(-2))]
        shown, truncated = pairs(items, start, completed, limit=3)
        self.assertEqual([(i.name, p and p.name) for i, p in shown], [("c", "b"), ("b", "a")])
        self.assertFalse(truncated)
        # No earlier snapshot: the first one has no baseline.
        shown, _ = pairs(items[1:2], start, completed, limit=3)
        self.assertEqual([(i.name, p) for i, p in shown], [("b", None)])
        # More in-month snapshots than the limit: the newest are kept with their real base, and truncated is set.
        shown, truncated = pairs(items, start, completed, limit=1)
        self.assertEqual(([(i.name, p.name) for i, p in shown], truncated), ([("c", "b")], True))
        # The extra row before the month is only a base, not a sign of truncation.
        shown, truncated = pairs(items, start, completed, limit=2)
        self.assertEqual(([(i.name, p.name) for i, p in shown], truncated), ([("c", "b"), ("b", "a")], False))
        days = group_days([{"source": "pages", "snapshot_id": 2, "at": at(3, 18).isoformat()},
                           {"source": "audit_issues", "snapshot_id": 1, "at": at(3, 9).isoformat()},
                           {"source": "pages", "snapshot_id": 1, "at": at(3, 9).isoformat()},
                           {"source": "pages", "snapshot_id": 0, "at": at(1, 23).isoformat()}])
        self.assertEqual([(day["date"], [(e["source"], e["snapshot_id"]) for e in day["events"]]) for day in days],
                         [("2026-10-01", [("pages", 0)]),
                          ("2026-10-03", [("audit_issues", 1), ("pages", 1), ("pages", 2)])])


class ChangeCalendarApiTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = get_user_model().objects.create_user("calendar@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Calendar org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Calendar project",
                                      canonical_origin="https://calendar.example.com")

    def crawl(self, project, paths, when, *, status=JobStatus.SUCCEEDED, actor=None):
        origin = project.canonical_origin
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=len(paths), pages_observed=len(paths), discovery={},
                                      completed_at=when)
        for path in paths:
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=origin + path,
                                             final_url=origin + path, status_code=200)
        return run

    def health(self, run, pages, issues):
        """A stored snapshot shaped like `build_site_health_snapshot` stores it."""
        origin = run.project.canonical_origin
        pages = [origin + path for path in pages]
        issues = {kind: [origin + path for path in paths] for kind, paths in issues.items()}
        result = compute_health(pages=pages, issues=issues, coverage_state="complete_for_crawl_scope")
        diagnostics = TechnicalDiagnosticsSnapshot.objects.create(crawl_run=run, project=run.project,
            input_hash="0" * 64, method_version="diagnostics-test", ruleset_version="test", output={"test": True})
        return SiteHealthSnapshot.objects.create(crawl_run=run, project=run.project, diagnostics=diagnostics,
            method_version=METHOD_VERSION, score=result["score"], band=result["band"], issues=result["issues"],
            areas=result["areas"], coverage={"state": "complete_for_crawl_scope",
                                             "pages_evaluated": result["pages_evaluated"],
                                             "evaluated_urls": sorted(pages),
                                             "checks_not_run": result["checks_not_run"],
                                             "checks_run": result["checks_run"]})

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def test_viewer_reads_crawl_page_and_audit_events_per_day_for_this_project_only(self):
        error = "observed_http_error_candidate"
        first = self.crawl(self.project, ["/", "/old"], at(-2))  # September: only a base for October
        morning = self.crawl(self.project, ["/", "/new"], at(3, 9))
        evening = self.crawl(self.project, ["/", "/new"], at(3, 18))
        unscored = self.crawl(self.project, ["/"], at(20))
        self.crawl(self.project, ["/"], at(21), status=JobStatus.CANCELLED)
        self.crawl(self.project, ["/", "/later"], at(33))  # November
        self.health(first, ["/", "/old"], {error: ["/old"]})
        self.health(morning, ["/", "/new"], {})
        self.health(evening, ["/", "/new"], {error: ["/new"]})
        stranger = get_user_model().objects.create_user("calendar-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other.example.com")
        self.crawl(other, ["/"], at(4), actor=stranger)
        viewer_user = get_user_model().objects.create_user("calendar-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/change-calendar/"

        response = viewer.get(url, {"month": "2026-10"})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        body = response.json()
        self.assertEqual((body["method"], body["month"], body["timezone"], body["start"]),
                         (METHOD, "2026-10", "UTC", "2026-10-01T00:00:00+00:00"))
        self.assertEqual(body["sources_not_included"], list(NOT_INCLUDED))
        self.assertEqual([(s["source"], s["truncated"]) for s in body["sources"]],
                         [("pages", False), ("audit_issues", False), ("rank_moves", False),
                          ("referring_domains", False), ("crux_regressions", False)])
        self.assertEqual([day["date"] for day in body["days"]], ["2026-10-03", "2026-10-20"])
        events = {(e["source"], e["crawl_run_id"]): e for day in body["days"] for e in day["events"]}
        self.assertEqual(set(events), {("pages", morning.pk), ("pages", evening.pk), ("pages", unscored.pk),
                                       ("audit_issues", morning.pk), ("audit_issues", evening.pk)})
        # The morning crawl compares with September's crawl; its base date is shown.
        pages = events[("pages", morning.pk)]
        self.assertEqual((pages["base"]["crawl_run_id"], pages["base"]["at"]), (first.pk, at(-2).isoformat()))
        self.assertEqual(pages["counts"], {"new": 1, "lost": 1, "entered": 0, "left": 0, "unchanged": 1})
        self.assertEqual((pages["seeds_match"], pages["site_health_scored"]), (True, True))
        # Two crawls on one day stay two events.
        self.assertEqual(events[("pages", evening.pk)]["counts"]["unchanged"], 2)
        # The crawl without a site health snapshot has no audit event and reads not scored.
        self.assertFalse(events[("pages", unscored.pk)]["site_health_scored"])
        self.assertEqual(events[("pages", unscored.pk)]["counts"]["lost"], 1)
        # /old was not evaluated by the morning crawl: not re-evaluated, never fixed.
        audit = events[("audit_issues", morning.pk)]
        self.assertEqual(audit["counts"], {"new": 0, "fixed": 0, "not_reevaluated": 1, "persisting": 0})
        self.assertEqual((audit["base"]["crawl_run_id"], audit["exact"]), (first.pk, True))
        self.assertEqual(audit["score_change"], audit["score"] - audit["base"]["score"])
        self.assertEqual(events[("audit_issues", evening.pk)]["counts"]["new"], 1)
        # September holds the project's first crawl and snapshot: no baseline, no counts.
        september = viewer.get(url, {"month": "2026-09"}).json()
        self.assertEqual([(e["source"], e["base"], e["counts"]) for e in september["days"][0]["events"]],
                         [("audit_issues", None, None), ("pages", None, None)])
        self.assertEqual(viewer.get(url, {"month": "2026-08"}).json()["days"], [])
        for params in ({"month": "2026-13"}, {"month": "x"}, {"month": ["2026-10", "2026-09"]}, {"extra": 1}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        self.assertEqual(viewer.get(url).status_code, 200)  # the current month by default
        outsider = self.client_for(get_user_model().objects.create_user("calendar-out@example.com",
                                                                        password="test-password"))
        self.assertEqual(outsider.get(url, {"month": "2026-10"}).status_code, 404)
        other_url = f"/api/organizations/{other_org.pk}/projects/{other.pk}/change-calendar/"
        self.assertEqual(viewer.get(other_url, {"month": "2026-10"}).status_code, 404)
        self.assertEqual(Client().get(url, {"month": "2026-10"}).status_code, 401)

    def observe(self, project, keyword, period, position, hour=6, actor=None):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
                                    handler="rank_calendar_fixture", method_version="fixture",
                                    input_snapshot={"query": keyword.keyword},
                                    idempotency_key=f"calendar-{keyword.pk}-{project.pk}-{period}-{hour}")
        landing = f"{project.canonical_origin}/{keyword.pk}" if position else ""
        return RankObservation.objects.create(
            project=project, keyword=keyword, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=datetime(period.year, period.month, period.day, hour, tzinfo=UTC),
            origin=project.canonical_origin, position=position, rank_absolute=position, landing_url=landing,
            own_results=[], ai_overview="absent")

    def test_rank_moves_are_one_event_per_sampled_day_against_each_keywords_previous_sample(self):
        track = lambda project, text, user=self.owner: TrackedKeyword.objects.create(  # noqa: E731
            project=project, keyword=text, location_code=2840, language_code="en", device="mobile",
            created_by=user)
        shoes, boots, hats = (track(self.project, text) for text in ("shoes", "boots", "hats"))
        september, first, second = date(2026, 9, 28), date(2026, 10, 5), date(2026, 10, 12)
        self.observe(self.project, shoes, september, 6)
        self.observe(self.project, hats, september, 3)
        self.observe(self.project, shoes, first, 2)
        self.observe(self.project, boots, first, None)
        self.observe(self.project, hats, first, None)
        self.observe(self.project, shoes, second, 4)
        self.observe(self.project, boots, second, None)
        stranger = get_user_model().objects.create_user("calendar-rank@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other =create_project(organization=create_organization(user=stranger, name="Other rank org"), user=stranger,
                               name="Other", canonical_origin="https://other-rank.example.com")
        self.observe(other, track(other, "shoes", stranger), first, 1, actor=stranger)
        self.observe(other, shoes, first, 1, hour=9, actor=stranger)  # filed under another project: never ours
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/change-calendar/"

        body = self.client_for(self.owner).get(url, {"month": "2026-10"}).json()
        self.assertNotIn("rank_moves", body["sources_not_included"])
        events = {e["date"]: e for day in body["days"] for e in day["events"] if e["source"] == "rank_moves"}
        self.assertEqual(sorted(events), ["2026-10-05", "2026-10-12"])
        five = events["2026-10-05"]
        self.assertEqual(five["keywords_sampled"], 3)
        # Leaving the returned top 10 is "left", never "lost"; a keyword without an earlier sample has no baseline.
        self.assertEqual({k: v for k, v in five["counts"].items() if v},
                         {"improved": 1, "left": 1, "no_baseline": 1})
        self.assertEqual(five["base"], {"per_keyword": True, "earliest_period_start": "2026-09-28",
                                        "latest_period_start": "2026-09-28"})
        self.assertEqual(five["at"], datetime(2026, 10, 5, 6, tzinfo=UTC).isoformat())
        self.assertEqual({k: v for k, v in events["2026-10-12"]["counts"].items() if v},
                         {"declined": 1, "not_comparable": 1})
        # A read cut inside a day leaves that whole day out and says truncated.
        window = month_window("2026-10")
        shown, truncated = rank_events(self.project, window[1], window[2], limit=2)
        self.assertEqual(([e["date"] for e in shown], truncated), (["2026-10-12"], True))
        self.assertEqual(shown[0]["keywords_sampled"], 2)
        shown, truncated = rank_events(self.project, window[1], window[2], limit=4)
        self.assertEqual(([e["date"] for e in shown], truncated), (["2026-10-12"], True))
        shown, truncated = rank_events(self.project, window[1], window[2], limit=5)
        self.assertEqual((sorted(e["date"] for e in shown), truncated), (["2026-10-05", "2026-10-12"], False))


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class ChangeCalendarReferringDomainTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp_profiles = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job
    payload = backlink_fixtures.BacklinkCompareApiTests.payload
    snapshot = backlink_fixtures.BacklinkCompareApiTests.snapshot
    client_for = backlink_fixtures.BacklinkCompareApiTests.client_for

    def setUp(self):
        self.setUp_profiles()
        DomainAlias.objects.create(organization=self.organization, project=self.project, origin="https://alias.example.com")

    def test_each_backlink_sample_is_an_event_of_referring_hosts_that_entered_or_left_its_targets_sample(self):
        first = self.snapshot("calendar-links-01", "https://a.example.org/p", "https://b.example.org/p")
        alias = self.snapshot("calendar-links-02", "https://z.example.org/p", origin="https://alias.example.com")
        second = self.snapshot("calendar-links-03", "https://b.example.org/p", "https://b.example.org/q",
                               "https://c.example.org/p")
        stranger = get_user_model().objects.create_user("calendar-links-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other links org"), user=stranger,
                               name="Other", canonical_origin="https://other-links.example.com")
        foreign = self.snapshot("calendar-links-04", "https://a.example.org/p", project=other, actor=stranger,
                                origin="https://other-links.example.com")
        second.refresh_from_db()
        collected = datetime.fromisoformat(second.output["collected_at"]).astimezone(UTC)
        month = f"{collected.year:04d}-{collected.month:02d}"
        viewer_user = get_user_model().objects.create_user("calendar-links-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/change-calendar/"

        response = self.client_for(viewer_user).get(url, {"month": month})
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertEqual(body["sources_not_included"], [])
        events = {e["job_id"]: e for day in body["days"] for e in day["events"] if e["source"] == "referring_domains"}
        self.assertEqual(set(events), {first.pk, alias.pk, second.pk})
        self.assertNotIn(foreign.pk, events)
        # The base is the previous sample of the same target (the alias sample is another target).
        event = events[second.pk]
        self.assertEqual((event["base"]["job_id"], event["hostname"], event["scope"]),
                         (first.pk, "traffic.example.com", "project"))
        self.assertEqual(event["counts"], {"entered": 1, "left": 1, "unchanged": 1})
        self.assertEqual(event["at"], collected.isoformat())
        for job in (first, alias):
            self.assertEqual((events[job.pk]["base"], events[job.pk]["counts"],
                              events[job.pk]["baseline_not_loaded"]), (None, None, False))
        # A scan cut before the base says baseline not loaded, never no baseline.
        window = month_window(month)
        shown, truncated = referring_domain_events(self.project, window[1], window[2], limit=1)
        self.assertEqual([(e["job_id"], e["base"], e["baseline_not_loaded"]) for e in shown],
                         [(second.pk, None, True)])
        self.assertTrue(truncated)
        # The month before holds none of these samples.
        _, start, _ = window
        before = month_window(f"{(start - timedelta(days=1)).year:04d}-{(start - timedelta(days=1)).month:02d}")
        self.assertEqual(referring_domain_events(self.project, before[1], before[2]), ([], False))


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}),
                   GOOGLE_PERFORMANCE_API_KEY="fixture_key_with_32_placeholder_chars")
class ChangeCalendarCruxTests(TransactionTestCase):
    setUp = crux_fixtures.MaterialCruxSourceTests.setUp
    date_part = staticmethod(crux_fixtures.MaterialCruxSourceTests.date_part)
    history = crux_fixtures.MaterialCruxSourceTests.history
    collect = crux_fixtures.MaterialCruxSourceTests.collect
    all_metrics = crux_fixtures.MaterialCruxSourceTests.all_metrics
    client_for = ChangeCalendarApiTests.client_for

    def test_each_crux_observation_is_an_event_against_its_own_previous_period_and_failures_read_not_assessed(self):
        material = self.collect(self.all_metrics(), key="calendar-crux-1")
        repeat = self.collect(self.all_metrics(), key="calendar-crux-2")
        desktop = self.all_metrics(lcp=(2500, 2600), inp=(200, 200), cls=("0.10", "0.10"))
        desktop["record"]["key"]["formFactor"] = "DESKTOP"
        quiet = self.collect(desktop, key="calendar-crux-3", strategy="desktop")
        legacy, broken, stale = (self.collect(self.all_metrics(), key=f"calendar-crux-{n}") for n in (4, 5, 6))
        PerformanceObservationSnapshot.objects.filter(pk=legacy.pk).update(raw_sha256=None)
        JobRun.objects.filter(pk=broken.job_id).update(status=JobStatus.FAILED)
        JobRun.objects.filter(pk=stale.job_id).update(
            config_snapshot={**stale.job.config_snapshot, "performance_credential": "rotated-key-reference"})
        collected = repeat.collected_at.astimezone(UTC)
        month = f"{collected.year:04d}-{collected.month:02d}"
        viewer = get_user_model().objects.create_user("calendar-crux-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/change-calendar/"

        response = self.client_for(viewer).get(url, {"month": month})
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertNotIn(self.target, response.content.decode())
        self.assertEqual((body["sources_not_included"], body["sources"][-1]),
                         ([], {"source": "crux_regressions", "method": "material-crux-threshold-candidate-v1",
                               "truncated": False}))
        events = {e["observation_id"]: e for day in body["days"] for e in day["events"]
                  if e["source"] == "crux_regressions"}
        self.assertEqual(set(events), {row.pk for row in (material, repeat, quiet, legacy, broken, stale)})
        end = timezone.now().date() - timedelta(days=2)
        first = events[material.pk]
        self.assertEqual((first["state"], first["form_factor"], first["observed_grain"], first["period_contract"]),
                         ("assessed", "PHONE", "page", "weekly_28_day_windows"))
        self.assertEqual((first["base"], first["period"]),
                         ({"start": (end - timedelta(days=34)).isoformat(), "end": (end - timedelta(days=7)).isoformat()},
                          {"start": (end - timedelta(days=27)).isoformat(), "end": end.isoformat()}))
        self.assertEqual(first["counts"], {**dict.fromkeys(CRUX_STATES, 0), "material_threshold_worsening_candidate": 3})
        lcp = first["metrics"][0]
        self.assertEqual((lcp["metric"], lcp["state"], lcp["absolute_increase"], lcp["previous"]["grade"],
                          lcp["current"]["grade"]),
                         ("LCP", "material_threshold_worsening_candidate", "500", "good", "needs_improvement"))
        self.assertEqual(first["at"], material.collected_at.astimezone(UTC).isoformat())
        # Collecting the same page, form factor and periods again repeats the earlier comparison.
        self.assertEqual((events[repeat.pk]["same_periods_as"], first["same_periods_as"]), (material.pk, None))
        self.assertEqual((events[quiet.pk]["form_factor"], events[quiet.pk]["same_periods_as"]), ("DESKTOP", None))
        self.assertEqual(events[quiet.pk]["counts"], {**dict.fromkeys(CRUX_STATES, 0), "below_material_change_floor": 1,
                                                      "no_threshold_worsening_observed": 2})
        # Unverifiable or no longer current sources are listed as not assessed, never as no worsening.
        for row, state in ((legacy, "not_assessed_original_integrity_unknown"),
                           (broken, "not_assessed_source_needs_review"),
                           (stale, "not_assessed_source_not_current")):
            self.assertEqual((events[row.pk]["state"], events[row.pk]["counts"], events[row.pk]["metrics"],
                              events[row.pk]["base"]), (state, None, [], None))
        # Newest first with a cap; another project's member sees nothing here and none of it in their own calendar.
        window = month_window(month)
        shown, truncated = crux_events(self.project, viewer, window[1], window[2], limit=2)
        self.assertEqual(([e["observation_id"] for e in shown], truncated), ([stale.pk, broken.pk], True))
        stranger = get_user_model().objects.create_user("calendar-crux-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other crux org"), user=stranger,
                               name="Other", canonical_origin="https://other-crux.example.com")
        client = self.client_for(stranger)
        self.assertEqual(client.get(url, {"month": month}).status_code, 404)
        own = client.get(f"/api/organizations/{other.organization_id}/projects/{other.pk}/change-calendar/",
                         {"month": month})
        self.assertEqual(own.status_code, 200, own.content)
        self.assertFalse([e for day in own.json()["days"] for e in day["events"] if e["source"] == "crux_regressions"])
