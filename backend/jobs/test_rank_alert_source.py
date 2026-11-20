import json
from datetime import date, datetime, timedelta, timezone as dt_timezone
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test import SimpleTestCase, TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project
from . import alert_digest_delivery as delivery, alert_digest_source as digest
from .alert_preferences import set_project_alert_preference
from .models import JobRun, ProjectAlertDelivery, ProjectAlertEpisodeClaim, RankObservation, TrackedKeyword
from .rank_alert_source import alert_kind, alerts, current_daily_rank_alert_source, target_position, variant_of_target


SITE = "https://rank-alerts.example.com"
P0, P1, P2 = date(2026, 10, 26), date(2026, 11, 2), date(2026, 11, 9)


def row(pk, keyword_id, period, position, *, landing=None, own=None, target="", previous_id=None):
    if own is None:
        own = [] if position is None else [landing or f"{SITE}/{keyword_id}"]
    landing = "" if position is None else (landing or own[0])
    return {"id": pk, "keyword_id": keyword_id, "period_start": period, "position": position,
            "observed_at": datetime(period.year, period.month, period.day, 6, tzinfo=dt_timezone.utc),
            "created_at": datetime(period.year, period.month, period.day, 7, tzinfo=dt_timezone.utc),
            "landing_url": landing, "target_url": target, "previous_id": previous_id,
            "own_results": [{"rank_group": (position or 0) + n * 3, "rank_absolute": 1, "url": url}
                            for n, url in enumerate(own)]}


class RankAlertRuleTests(SimpleTestCase):
    """C03.5a: deterministic, change-based kinds; nothing past the returned top 10 is read as unranked."""

    def test_lost_and_outranked_fire_on_transitions_only(self):
        target = f"{SITE}/shoes"
        cases = [
            ("lost", row(2, 1, P2, None), row(1, 1, P1, 4)),
            (None, row(2, 1, P2, None), row(1, 1, P1, None)),  # out both times: no new information
            (None, row(2, 1, P2, None), None),  # no baseline is never "lost"
            (None, row(2, 1, P2, 3), row(1, 1, P1, None)),  # new in the top 10: no alert kind here
            # Our best URL is another page: fires on the first observation and on a transition...
            ("outranked", row(2, 1, P2, 2, own=[f"{SITE}/sale", target], target=target), None),
            ("outranked", row(2, 1, P2, 2, own=[f"{SITE}/sale"], target=target),
             row(1, 1, P1, 3, landing=target, target=target)),
            # ...but a persisting mismatch for the same target alerts once.
            (None, row(2, 1, P2, 2, own=[f"{SITE}/sale"], target=target),
             row(1, 1, P1, 5, own=[f"{SITE}/other"], target=target)),
            # A new target is a new condition.
            ("outranked", row(2, 1, P2, 2, own=[f"{SITE}/sale"], target=target),
             row(1, 1, P1, 5, own=[f"{SITE}/other"], target=f"{SITE}/old-target")),
            (None, row(2, 1, P2, 2, landing=target.upper().replace("/SHOES", "/shoes"), target=target), None),
            (None, row(2, 1, P2, 2, own=[f"{SITE}/sale"]), None),  # no target set
            (None, row(2, 1, P2, None, target=target), row(1, 1, P1, None, target=target)),
        ]
        for expected, current, previous in cases:
            with self.subTest(current=current, previous=previous):
                self.assertEqual(alert_kind(current, previous), expected)

    def test_target_position_variants_and_minimized_rows(self):
        target = f"{SITE}/shoes"
        current = row(5, 1, P2, 2, own=[f"{SITE}/sale", target], target=target, previous_id=4)
        self.assertEqual(target_position(current), 5)
        self.assertIsNone(target_position(row(5, 1, P2, 2, own=[f"{SITE}/sale"], target=target)))
        malformed = {**current, "own_results": [None, {"rank_group": "1", "url": target}, {"rank_group": 8}]}
        self.assertIsNone(target_position(malformed))
        # Search engines index these separately, so each is "another URL", flagged as a variant of the target.
        for landing in (f"{SITE}/shoes/", "https://www.rank-alerts.example.com/shoes", "http://rank-alerts.example.com/shoes"):
            with self.subTest(landing=landing):
                self.assertTrue(variant_of_target(landing, target))
                self.assertEqual(alert_kind(row(2, 1, P2, 1, landing=landing, target=target), None), "outranked")
        for landing in (target, f"{SITE}/shoes?a=1", f"{SITE}/sale", "http://[bad"):
            with self.subTest(landing=landing):
                self.assertFalse(variant_of_target(landing, target))
        lost = row(7, 2, P2, None, previous_id=6)
        result = alerts([current, lost, row(9, 3, P2, 4, previous_id=8)],
                        {4: row(4, 1, P1, 1, landing=target, target=target), 6: row(6, 2, P1, 7),
                         8: row(8, 3, P1, 6)})
        self.assertEqual([(item["observation_id"], item["kind"]) for item in result], [(5, "outranked"), (7, "lost")])
        self.assertEqual(result[0], {
            "observation_id": 5, "keyword_id": 1, "kind": "outranked", "period_start": "2026-11-09",
            "recorded_at": "2026-11-09T07:00:00+00:00", "position": 2, "previous_observation_id": 4,
            "previous_period_start": "2026-11-02", "previous_position": 1, "target_position": 5,
            "landing_variant_of_target": False})
        self.assertEqual((result[1]["position"], result[1]["previous_position"], result[1]["target_position"],
                          result[1]["landing_variant_of_target"]), (None, 7, None, None))
        self.assertNotIn(SITE, json.dumps(result))


@override_settings(STORAGES=TEST_STORAGES, ALERT_DIGEST_DELIVERY_ENABLED=True)
class RankAlertDigestTests(TestCase):
    def setUp(self):
        self.now = timezone.now()
        self.end = self.now.replace(hour=0, minute=0, second=0, microsecond=0)
        self.start = self.end - timedelta(days=1)
        users = get_user_model().objects
        with patch("django.utils.timezone.now", return_value=self.start - timedelta(hours=3)):
            self.owner = users.create_user("rank-alert-owner@example.com", password="test-password")
            self.viewer = users.create_user("rank-alert-viewer@example.com", password="test-password")
            self.stranger = users.create_user("rank-alert-stranger@example.com", password="test-password")
            for user in (self.owner, self.viewer, self.stranger):
                EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
            self.organization = create_organization(user=self.owner, name="Rank alert org")
            self.project = create_project(organization=self.organization, user=self.owner, name="Rank alert project",
                                          canonical_origin=SITE)
            OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                                  role=MembershipRole.VIEWER)
            self.other = create_project(organization=create_organization(user=self.stranger, name="Other alert org"),
                                        user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        self.jobs = 0

    def enable(self, user, families, revision=0):
        with patch("django.utils.timezone.now", return_value=self.start + timedelta(minutes=30)):
            set_project_alert_preference(project=self.project, actor=user, frequency="daily",
                                         source_families=families, expected_revision=revision)

    def track(self, project, user, text, target=""):
        return TrackedKeyword.objects.create(project=project, keyword=text, location_code=2840, language_code="en",
                                             device="mobile", target_url=target, created_by=user)

    def observe(self, project, item, period, position, created, *, own=(), target=""):
        self.jobs += 1
        actor = self.owner if project == self.project else self.stranger
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor,
                                    handler="rank_alert_fixture", method_version="fixture",
                                    input_snapshot={"query": item.keyword}, idempotency_key=f"alert-{self.jobs}")
        own = list(own) or ([f"{project.canonical_origin}/{item.pk}"] if position else [])
        observation = RankObservation.objects.create(
            project=project, keyword=item, job=job, method_version="rank-observation-v1", period_start=period,
            observed_at=datetime(period.year, period.month, period.day, 6, tzinfo=dt_timezone.utc),
            origin=project.canonical_origin, target_url=target, position=position, rank_absolute=position,
            landing_url=own[0] if position else "", ai_overview="absent",
            own_results=[{"rank_group": position + 3 * n, "rank_absolute": position + 3 * n, "url": url}
                         for n, url in enumerate(own)] if position else [])
        RankObservation.objects.filter(pk=observation.pk).update(created_at=created)
        return observation

    def test_rank_only_digest_reserves_rank_claims_without_keyword_text_or_urls(self):
        at = lambda hours: self.start + timedelta(hours=hours)
        shoes_target, hats_target = f"{SITE}/shoes", f"{SITE}/hats"
        shoes = self.track(self.project, self.owner, "hiddenkw shoes", shoes_target)
        boots = self.track(self.project, self.owner, "hiddenkw boots")
        socks = self.track(self.project, self.owner, "hiddenkw socks", f"{SITE}/socks")
        hats = self.track(self.project, self.owner, "hiddenkw hats", hats_target)
        caps = self.track(self.project, self.owner, "hiddenkw caps")
        earlier = at(-48)
        self.observe(self.project, shoes, P1, 3, earlier, own=[shoes_target], target=shoes_target)
        shoes_now = self.observe(self.project, shoes, P2, 2, at(1), own=[f"{SITE}/sale", shoes_target],
                                 target=shoes_target)
        boots_before = self.observe(self.project, boots, P1, 4, earlier)
        boots_now = self.observe(self.project, boots, P2, None, at(2))
        self.observe(self.project, socks, P1, 1, earlier, own=[f"{SITE}/old"], target=f"{SITE}/socks")
        self.observe(self.project, socks, P2, 1, at(3), own=[f"{SITE}/old"], target=f"{SITE}/socks")  # persisting
        hats_now = self.observe(self.project, hats, P2, 3, at(4), own=[f"{SITE}/hats/"], target=hats_target)
        self.observe(self.project, caps, P0, 2, earlier)
        self.observe(self.project, caps, P1, None, at(0.1))  # recorded before the intent was saved
        scarves = self.track(self.project, self.owner, "hiddenkw scarves")
        self.observe(self.project, scarves, P1, 2, earlier)
        self.observe(self.project, scarves, P2, None, self.end)  # a real drop, recorded today: outside the day
        # Another tenant's rows never count, even an observation filed under its project naming our keyword.
        theirs = self.track(self.other, self.stranger, "their boots")
        self.observe(self.other, theirs, P1, 2, earlier)
        self.observe(self.other, theirs, P2, None, at(5))
        self.observe(self.other, boots, P2, None, at(6))

        self.enable(self.owner, ["crawl_failure"])
        with CaptureQueriesContext(connection) as queries:
            self.assertEqual(current_daily_rank_alert_source(project=self.project, recipient=self.owner)["state"],
                             "unavailable_rank_alert_intent")
        self.assertFalse(any('"jobs_rankobservation"' in query["sql"] for query in queries))

        self.enable(self.viewer, ["rank_tracking"])  # a viewer may receive; rank-only binds through the loop
        source = digest.current_daily_digest_source(project=self.project, recipient=self.viewer)
        self.assertEqual(source["source_families"], ["rank_tracking"])
        self.assertEqual(source["episodes"], [f"rank:{hats_now.pk}:outranked", f"rank:{boots_now.pk}:lost",
                                              f"rank:{shoes_now.pk}:outranked"])
        rows = {item["observation_id"]: item for item in source["sources"]["rank_tracking"]["rows"]}
        self.assertEqual((rows[shoes_now.pk]["target_position"], rows[shoes_now.pk]["previous_position"],
                          rows[shoes_now.pk]["landing_variant_of_target"]), (5, 3, False))
        self.assertEqual((rows[boots_now.pk]["previous_observation_id"], rows[boots_now.pk]["position"]),
                         (boots_before.pk, None))
        self.assertEqual((rows[hats_now.pk]["previous_observation_id"], rows[hats_now.pk]["target_position"],
                          rows[hats_now.pk]["landing_variant_of_target"]), (None, None, True))
        self.assertFalse(source["sources"]["rank_tracking"]["has_more"])
        for private in (SITE, "hiddenkw", self.viewer.email):
            self.assertNotIn(private, json.dumps(source))

        delivery_id = delivery.reserve_daily_alert_digest(project=self.project, recipient=self.viewer)
        row = ProjectAlertDelivery.objects.get(pk=delivery_id)
        self.assertEqual(sorted(ProjectAlertEpisodeClaim.objects.filter(delivery=row).values_list("episode_key", flat=True)),
                         sorted(source["episodes"]))
        subject, body = delivery._message(row, self.project, self.viewer)
        rank_link = f"/app/rank-tracking/{self.organization.pk}/{self.project.pk}"
        for text in ("selects 3 operational source records", "1 tracked keyword(s) were in the returned top 10",
                     "for 2 tracked keyword(s) another of your URLs ranked best", "does not mean unranked",
                     "No new analysis", "review the keywords and URLs on the rank tracking page: ",
                     rank_link, f"/app/reports/{self.organization.pk}/{self.project.pk}"):
            self.assertIn(text, body)
        for private in (SITE, "hiddenkw", "shoes"):
            self.assertNotIn(private, subject + body)
        get_user_model().objects.filter(pk=self.viewer.pk).update(product_language="tr")
        self.viewer.refresh_from_db()
        with override_settings(DEBUG=True):
            _subject, body = delivery._message(row, self.project, self.viewer)
        for text in ("3 işlem kaynak kaydı", "1 izlenen anahtar kelime", "sıralanmadığı anlamına gelmez",
                     "2 izlenen anahtar kelimede", "sıralama takibi sayfasında inceleyin: ", rank_link,
                     f"/app/reports/{self.organization.pk}/{self.project.pk}"):
            self.assertIn(text, body)

        # A recipient who lost project access gets nothing.
        OrganizationMembership.objects.filter(user=self.viewer).delete()
        with self.assertRaises(PermissionDenied):
            current_daily_rank_alert_source(project=self.project, recipient=self.viewer)

    def test_recent_alerts_read_lists_this_projects_conditions_to_viewers_without_a_preference(self):
        """C03.6e1: the page read uses the digest rules over 30 days, for any viewer, with keyword text and URLs."""
        at = lambda hours: self.start + timedelta(hours=hours)
        target = f"{SITE}/shoes"
        shoes = self.track(self.project, self.owner, "pagekw shoes", target)
        boots = self.track(self.project, self.owner, "pagekw boots")
        scarves = self.track(self.project, self.owner, "pagekw scarves")
        old = self.track(self.project, self.owner, "pagekw old")
        self.observe(self.project, shoes, P1, 3, at(-48), own=[target], target=target)
        shoes_now = self.observe(self.project, shoes, P2, 2, at(1), own=[f"{SITE}/sale", target], target=target)
        self.observe(self.project, boots, P1, 4, at(-48))
        boots_now = self.observe(self.project, boots, P2, None, at(2))
        self.observe(self.project, scarves, P1, 2, at(-48))
        scarves_now = self.observe(self.project, scarves, P2, None, self.end)  # today: outside the digest, inside here
        self.observe(self.project, old, P0, 2, self.now - timedelta(days=50))
        self.observe(self.project, old, P1, None, self.now - timedelta(days=40))  # a drop before the 30-day window
        theirs = self.track(self.other, self.stranger, "their boots")
        self.observe(self.other, theirs, P1, 2, at(-48))
        theirs_now = self.observe(self.other, theirs, P2, None, at(5))
        self.observe(self.other, boots, P2, None, at(6))  # filed under the other project with our keyword: never read

        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/rank-tracking/alerts/"
        self.assertEqual(self.client.get(url).status_code, 401)
        self.client.force_login(self.viewer)  # a viewer with no alert preference at all
        data = self.client.get(url).json()
        self.assertEqual((data["project_id"], data["method_version"], data["source_method"], data["window_days"]),
                         (self.project.pk, "rank-alerts-recent-v1", "optional-daily-rank-alert-source-v1", 30))
        self.assertEqual([(row["observation_id"], row["kind"], row["keyword"]) for row in data["alerts"]],
                         [(scarves_now.pk, "lost", "pagekw scarves"), (boots_now.pk, "lost", "pagekw boots"),
                          (shoes_now.pk, "outranked", "pagekw shoes")])
        shoes_row = data["alerts"][2]
        self.assertEqual((shoes_row["location_code"], shoes_row["language_code"], shoes_row["device"],
                          shoes_row["position"], shoes_row["previous_position"], shoes_row["target_position"],
                          shoes_row["landing_variant_of_target"], shoes_row["landing_url"], shoes_row["target_url"]),
                         (2840, "en", "mobile", 2, 3, 5, False, f"{SITE}/sale", target))
        self.assertEqual((data["alerts"][1]["landing_url"], data["alerts"][1]["target_url"],
                          data["alerts"][1]["previous_position"]), (None, None, 4))
        self.assertEqual((data["counts"], data["alerts_total"], data["has_more"], data["candidates_truncated"]),
                         ({"lost": 2, "outranked": 1}, 3, False, False))
        self.assertNotIn("their boots", json.dumps(data))
        self.assertEqual(self.client.get(url, {"days": "90"}).status_code, 400)
        self.assertFalse(ProjectAlertDelivery.objects.exists())  # reading is never sending

        # Tenant isolation: an outsider gets 404 here, and their own project lists only their own row.
        self.client.force_login(self.stranger)
        self.assertEqual(self.client.get(url).status_code, 404)
        other_url = f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}/rank-tracking/alerts/"
        self.assertEqual([row["observation_id"] for row in self.client.get(other_url).json()["alerts"]],
                         [theirs_now.pk])
