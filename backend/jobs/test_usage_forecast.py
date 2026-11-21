from datetime import datetime, timedelta, timezone as dt_timezone
import json

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import JobRun, JobSchedule, UsageReservation
from .usage_forecast import forecast_window, job_estimate, quota_forecast

NOW = datetime(2026, 11, 20, 12, tzinfo=dt_timezone.utc)
CRAWL = {"seeds": [], "page_limit": 7}


class ForecastWindowTests(SimpleTestCase):
    """C22.1a: the run-out projection is a pure function; a date is never invented."""

    def window(self, used, remaining, days=10, window_days=30):
        return forecast_window(used_in_lookback=used, lookback_start=NOW - timedelta(days=days), now=NOW,
                               remaining=remaining, window_end=NOW + timedelta(days=window_days))

    def test_projection_and_reasons(self):
        self.assertEqual(self.window(20, 10), {"reason": None, "daily_burn": "2.00",
                                               "runs_out_at": (NOW + timedelta(days=5)).isoformat()})
        lasts = self.window(20, 100)
        self.assertEqual((lasts["reason"], lasts["runs_out_at"], lasts["projected_units_at_window_end"]),
                         ("lasts_through_window", None, 80))
        self.assertEqual(self.window(0, 10)["reason"], "no_recent_usage")
        self.assertEqual(self.window(0, 10)["runs_out_at"], None)
        short = forecast_window(used_in_lookback=50, lookback_start=NOW - timedelta(hours=23), now=NOW,
                                remaining=1, window_end=NOW + timedelta(days=30))
        self.assertEqual((short["reason"], short["runs_out_at"], short["daily_burn"]),
                         ("less_than_one_day_of_history", None, None))
        exhausted = self.window(20, 0)
        self.assertEqual((exhausted["reason"], exhausted["runs_out_at"]), ("exhausted", NOW.isoformat()))
        # Runs out exactly at the window end counts as lasting through it (the window has ended by then).
        edge = forecast_window(used_in_lookback=10, lookback_start=NOW - timedelta(days=10), now=NOW,
                               remaining=10, window_end=NOW + timedelta(days=10))
        self.assertEqual(edge["reason"], "lasts_through_window")


class UsageForecastApiTests(TransactionTestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("usage-owner@example.com", password="test-password")
        self.stranger = users.create_user("usage-stranger@example.com", password="test-password")
        self.viewer = users.create_user("usage-viewer@example.com", password="test-password")
        for user in (self.owner, self.stranger, self.viewer):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Usage org")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer,
                                              role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Usage project",
                                      canonical_origin="https://own.example.com")
        self.other = create_project(organization=create_organization(user=self.stranger, name="Other usage org"),
                                    user=self.stranger, name="Other", canonical_origin="https://other.example.com")
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/usage/"
        self.estimate_url, self.forecast_url = base + "estimate/", base + "forecast/"
        self.jobs = 0

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def post(self, user, body, url=None):
        return self.client_for(user).post(url or self.estimate_url, data=json.dumps(body),
                                          content_type="application/json")

    def reserve(self, units, created_at):
        self.jobs += 1
        job = JobRun.objects.create(organization=self.organization, project=self.project, actor=self.owner,
                                    handler="usage_forecast_fixture", method_version="fixture",
                                    input_snapshot={"fixture": True}, idempotency_key=f"usage-forecast-{self.jobs}")
        reservation = UsageReservation.objects.create(
            job=job, organization=self.organization, project=self.project, provider="crawler",
            period_start=created_at.date().replace(day=1), reserved_units=units)
        UsageReservation.objects.filter(pk=reservation.pk).update(created_at=created_at)
        return reservation

    def test_estimate_reports_units_fit_and_writes_nothing(self):
        counts = (JobRun.objects.count(), UsageReservation.objects.count(), JobSchedule.objects.count())
        response = self.post(self.owner, {"handler": "crawl_site", "input": CRAWL})
        self.assertEqual(response.status_code, 200, response.content)
        estimate = response.json()["estimate"]
        self.assertEqual((estimate["method"], estimate["provider"], estimate["units"], estimate["fits"],
                          estimate["blocked_by"]), ("usage-forecast-v1", "crawler", 7, True, []))
        self.assertEqual((estimate["commercial"]["kind"], estimate["commercial"]["fits"]), ("trial", True))
        self.assertEqual([row["scope"] for row in estimate["internal_month"]["scopes"]],
                         ["organization", "project", "provider"])
        self.assertNotIn("repeat", estimate)
        # A ceiling below the request blocks it and names the scope; no job or reservation is written.
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=5):
            blocked = self.post(self.owner, {"handler": "crawl_site", "input": CRAWL}).json()["estimate"]
        self.assertEqual((blocked["fits"], blocked["blocked_by"]), (False, ["internal_project"]))
        self.assertEqual((JobRun.objects.count(), UsageReservation.objects.count(), JobSchedule.objects.count()), counts)

    def test_repeat_projects_slots_and_the_first_run_out(self):
        now = timezone.now().replace(day=10, hour=12, minute=0, second=0, microsecond=0)
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=15):
            estimate = job_estimate(project=self.project, actor=self.owner, handler="crawl_site",
                                    input_snapshot=CRAWL, repeat={"interval_minutes": 1440, "occurrences": 3},
                                    now=now)
        repeat = estimate["repeat"]
        self.assertEqual((repeat["units_per_run"], repeat["total_units"], repeat["first_at"]),
                         (7, 21, (now + timedelta(days=1)).isoformat()))
        project_scope = next(row for row in estimate["internal_month"]["scopes"] if row["scope"] == "project")
        self.assertEqual((project_scope["slots_in_window"], project_scope["units_in_window"],
                          project_scope["runs_out_at"]), (3, 21, (now + timedelta(days=3)).isoformat()))
        self.assertEqual(repeat["runs_out_at"], (now + timedelta(days=3)).isoformat())
        for bad in ({"interval_minutes": 59, "occurrences": 3}, {"interval_minutes": 1440, "occurrences": 0},
                    {"interval_minutes": 1440, "occurrences": 367}, {"interval_minutes": True, "occurrences": 3}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                job_estimate(project=self.project, actor=self.owner, handler="crawl_site", input_snapshot=CRAWL,
                             repeat=bad, now=now)

    def test_estimate_is_project_scoped_role_checked_and_strict(self):
        body = {"handler": "crawl_site", "input": CRAWL}
        self.assertEqual(self.post(self.stranger, body).status_code, 404)
        other_url = f"/api/organizations/{self.other.organization_id}/projects/{self.other.pk}/usage/estimate/"
        self.assertEqual(self.post(self.owner, body, other_url).status_code, 404)
        self.assertEqual(self.post(self.viewer, body).status_code, 403)
        self.assertEqual(Client().post(self.estimate_url, data=json.dumps(body),
                                       content_type="application/json").status_code, 401)
        self.assertEqual(self.client_for(self.owner).get(self.estimate_url).status_code, 405)
        for bad in ({"handler": "no_such_handler", "input": {}}, {"handler": "crawl_site", "input": {"seeds": []}},
                    {"handler": "crawl_site", "input": {**CRAWL, "page_limit": True}},
                    {"handler": "crawl_site", "input": CRAWL, "extra": 1},
                    {"handler": "crawl_site", "input": CRAWL, "repeat": {"interval_minutes": 1440}},
                    {"handler": "crawl_site"}, {"handler": ["crawl_site"], "input": CRAWL}, []):
            self.assertEqual(self.post(self.owner, bad).status_code, 400, bad)
        self.assertEqual(self.client_for(self.owner).post(self.estimate_url, data="{", content_type="application/json")
                         .status_code, 400)

    def test_forecast_projects_recent_burn_for_managers_only(self):
        now = timezone.now().replace(day=20, hour=12, minute=0, second=0, microsecond=0)
        self.reserve(10, now.replace(day=15))
        with override_settings(INTERNAL_PROJECT_MONTHLY_UNITS=12):
            forecast = quota_forecast(project=self.project, actor=self.owner, now=now)
        windows = {row["scope"]: row for row in forecast["windows"]}
        self.assertEqual(list(windows), ["commercial", "internal_organization", "internal_project"])
        project_window = windows["internal_project"]
        self.assertEqual((project_window["used_units"], project_window["remaining_units"],
                          project_window["units_in_lookback"]), (10, 2, 10))
        self.assertEqual(project_window["forecast"]["runs_out_at"],
                         (now + timedelta(seconds=2 * 14 * 86400 // 10)).isoformat())
        self.assertEqual(windows["internal_organization"]["forecast"]["reason"], "lasts_through_window")
        self.assertEqual(forecast["by_provider"], [{"provider": "crawler", "units_in_lookback": 10}])

        response = self.client_for(self.owner).get(self.forecast_url)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["forecast"]["method"], "usage-forecast-v1")
        self.assertEqual(self.client_for(self.viewer).get(self.forecast_url).status_code, 403)
        self.assertEqual(self.client_for(self.stranger).get(self.forecast_url).status_code, 404)
        self.assertEqual(Client().get(self.forecast_url).status_code, 401)
        self.assertEqual(self.client_for(self.owner).get(self.forecast_url, {"x": "1"}).status_code, 400)
