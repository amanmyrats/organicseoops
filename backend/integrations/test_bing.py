from datetime import date, datetime, timedelta, timezone as dt_timezone
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from jobs.models import JobStatus
from tenancy.services import create_organization, create_project
from .bing_auth import connect_api_key, verified_site
from .bing_models import BingWebmasterGrant
from .bing_sync import execute_sync, parse_feeds, parse_queries, parse_traffic, queue_sync, source_day
from .bing_transport import BingError

ORIGIN = "https://bing.example.com"


def wcf(day, offset="+0000"):
    return f"/Date({int(datetime(day.year, day.month, day.day, 12, tzinfo=dt_timezone.utc).timestamp() * 1000)}{offset})/"


class BingParserTests(TransactionTestCase):
    def test_source_day_keeps_provider_offset(self):
        self.assertEqual(source_day("/Date(1316156400000-0700)/"), date(2011, 9, 16))
        for bad in ("2026-01-01", "/Date(abc)/", "/Date(1+2500)/", None):
            with self.subTest(bad=bad), self.assertRaises(BingError):
                source_day(bad)

    def test_traffic_absent_days_and_nulls_are_never_zero(self):
        start = date(2026, 10, 1)
        rows, complete = parse_traffic({"d": [{"Date": wcf(start), "Clicks": 3, "Impressions": 40}]}, start=start, end=start + timedelta(days=1))
        self.assertEqual((len(rows), complete), (1, False))
        rows, complete = parse_traffic({"d": [{"Date": wcf(start), "Clicks": None, "Impressions": 40}]}, start=start, end=start)
        self.assertEqual((rows[0]["clicks"], complete), (None, False))
        with self.assertRaises(BingError):
            parse_traffic({"d": [{"Date": wcf(start), "Clicks": -1}]}, start=start, end=start)
        with self.assertRaises(BingError):
            parse_traffic({"d": [{"Date": wcf(start)}, {"Date": wcf(start)}]}, start=start, end=start)

    def test_queries_are_bounded_and_truncation_is_labelled(self):
        start = date(2026, 10, 1)
        rows, total = parse_queries({"d": [{"Date": wcf(start), "Query": "q" * 250, "Impressions": 1000, "Clicks": 1,
            "AvgImpressionPosition": 3.5, "AvgClickPosition": 2}] + [{"Date": wcf(start), "Query": f"query {n}",
            "Impressions": n} for n in range(60)]}, start=start, end=start)
        self.assertEqual((len(rows), total), (50, 61))
        long = next(row for row in rows if row["query_truncated"])
        self.assertEqual((len(long["query"]), long["avg_impression_position"]), (200, "3.5"))

    def test_feeds_hide_urls_outside_the_origin_and_year_one_sentinels(self):
        feeds = parse_feeds({"d": [{"Url": ORIGIN + "/sitemap.xml", "Status": "Success", "Type": "Sitemap", "UrlCount": 12,
            "LastCrawled": "/Date(-62135596800000)/", "Submitted": wcf(date(2026, 9, 1))},
            {"Url": "https://other.example.org/s.xml"}]}, origin=ORIGIN)
        self.assertEqual((feeds[0]["url"], feeds[0]["last_crawled"], feeds[0]["submitted"]), (ORIGIN + "/sitemap.xml", None, "2026-09-01"))
        self.assertEqual((feeds[1]["url"], feeds[1]["url_outside_origin"]), (None, True))

    def test_verified_site_requires_exactly_one_verified_match(self):
        self.assertEqual(verified_site({"d": [{"Url": ORIGIN + "/", "IsVerified": True}]}, origin=ORIGIN), ORIGIN + "/")
        for sites in ([{"Url": ORIGIN + "/", "IsVerified": False}], [{"Url": "http://bing.example.com/", "IsVerified": True}],
                      [{"Url": ORIGIN, "IsVerified": True}, {"Url": ORIGIN + "/", "IsVerified": True}]):
            with self.subTest(sites=sites), self.assertRaises(BingError):
                verified_site({"d": sites}, origin=ORIGIN)


@override_settings(BING_WEBMASTER_ENABLED=True, BING_WEBMASTER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BingSyncTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("bing@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Bing org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Bing project", canonical_origin=ORIGIN)
        self.day = timezone.now().date() - timedelta(days=3)

    def fake(self, overrides=None):
        responses = {"GetUserSites": {"d": [{"Url": ORIGIN + "/", "IsVerified": True}]},
            "GetRankAndTrafficStats": {"d": [{"Date": wcf(self.day), "Clicks": 5, "Impressions": 70}]},
            "GetQueryStats": {"d": [{"Date": wcf(self.day), "Query": "seo audit", "Impressions": 30, "Clicks": 2}]},
            "GetCrawlStats": {"d": [{"Date": wcf(self.day), "CrawledPages": 12}]},
            "GetFeeds": {"d": []}, **(overrides or {})}
        self.calls = []

        def bing_json(method=None, *, params=None, token=None, api_key=None, form=None, checkpoint, limit=262144):
            checkpoint(); self.calls.append(method)
            value = responses[method]
            if isinstance(value, Exception):
                raise value
            return value
        return bing_json

    def connect(self):
        with patch("integrations.bing_auth.bing_json", side_effect=self.fake()):
            return connect_api_key(project=self.project, actor=self.owner, origin=ORIGIN, api_key="A" * 32)

    def queue(self, grant, key="bing-sync-0001"):
        with patch("jobs.tasks.sync_bing_task.apply_async"):
            return queue_sync(project=self.project, actor=self.owner, grant_id=grant.pk, expected_revision=grant.revision,
                date_start=self.day.isoformat(), date_end=self.day.isoformat(), idempotency_key=key)

    def test_api_key_connection_binds_to_the_exact_verified_site(self):
        grant = self.connect()
        self.assertEqual((grant.state, grant.site_url, grant.kind), ("active", ORIGIN + "/", "api_key"))
        self.assertNotIn("A" * 32, grant.encrypted_credentials)
        with self.assertRaises(ValidationError):
            self.connect()

    def test_failed_verification_deletes_the_stored_key(self):
        with patch("integrations.bing_auth.bing_json", side_effect=self.fake({"GetUserSites": {"d": []}})), self.assertRaises(BingError):
            connect_api_key(project=self.project, actor=self.owner, origin=ORIGIN, api_key="A" * 32)
        grant = BingWebmasterGrant.objects.get()
        self.assertEqual((grant.state, grant.encrypted_credentials), ("revoked", ""))

    def test_sync_records_sections_and_optional_gaps_stay_unavailable(self):
        grant = self.connect()
        job = self.queue(grant)
        with patch("integrations.bing_sync.bing_json", side_effect=self.fake({"GetQueryStats": BingError("provider_unavailable")})):
            self.assertTrue(execute_sync(job.pk))
        job.refresh_from_db()
        self.assertEqual(job.status, JobStatus.PARTIALLY_SUCCEEDED)
        self.assertEqual(job.output["sections"]["queries"], "unavailable_provider_unavailable")
        self.assertIsNone(job.output["query_rows_in_window"])
        self.assertEqual(job.output["traffic"][0]["clicks"], 5)
        self.assertEqual(self.calls.count("GetUserSites"), 2)  # verified before and after reading

    def test_complete_sync_succeeds_and_duplicate_keys_are_bound(self):
        grant = self.connect()
        job = self.queue(grant)
        self.assertEqual(self.queue(grant).pk, job.pk)
        with patch("integrations.bing_sync.bing_json", side_effect=self.fake()):
            self.assertTrue(execute_sync(job.pk))
        job.refresh_from_db()
        self.assertEqual((job.status, job.output["complete_window"]), (JobStatus.SUCCEEDED, True))

    def test_site_losing_verification_mid_sync_fails_without_evidence(self):
        grant = self.connect()
        job = self.queue(grant)
        with patch("integrations.bing_sync.bing_json", side_effect=self.fake({"GetUserSites": {"d": []}})):
            self.assertFalse(execute_sync(job.pk))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category, job.output), (JobStatus.FAILED, "verified_property_unavailable", {}))


@override_settings(BING_WEBMASTER_ENABLED=True, BING_WEBMASTER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BingOAuthTests(TransactionTestCase):
    setUp_sync = BingSyncTests.setUp
    fake = BingSyncTests.fake
    queue = BingSyncTests.queue

    def setUp(self):
        from .bing_auth import seal
        from .bing_models import BingWebmasterApplication
        self.setUp_sync()
        self.callback = "https://app.example.com/api/integrations/bing/oauth/callback/"
        BingWebmasterApplication.objects.create(client_id="bing-client", redirect_uri=self.callback,
            encrypted_secret=seal("application", "s" * 32))

    def oauth_fake(self, expires_in=3600):
        base = self.fake()
        def bing_json(method=None, *, params=None, token=None, api_key=None, form=None, checkpoint, limit=262144):
            if form is not None:
                checkpoint(); self.calls.append(("token", form["grant_type"]))
                return {"token_type": "bearer", "expires_in": expires_in, "access_token": "A" * 40, "refresh_token": "R" * 40}
            return base(method, params=params, token=token, api_key=api_key, checkpoint=checkpoint)
        return bing_json

    def consent(self):
        from urllib.parse import parse_qs, urlsplit
        from .bing_auth import begin_consent, complete_consent
        url = begin_consent(project=self.project, actor=self.owner, origin=ORIGIN, session_key="B" * 32)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("integrations.bing_auth.bing_json", side_effect=self.oauth_fake()):
            return complete_consent(actor=self.owner, session_key="B" * 32, state=state, callback_url=self.callback, code="code-1234567")

    def test_oauth_consent_binds_the_verified_site_and_refreshes_once_when_expiring(self):
        grant = self.consent()
        self.assertEqual((grant.state, grant.kind, grant.site_url), ("active", "oauth", ORIGIN + "/"))
        self.assertNotIn("A" * 40, grant.encrypted_credentials)
        BingWebmasterGrant.objects.filter(pk=grant.pk).update(expires_at=timezone.now() + timedelta(minutes=1))
        grant.refresh_from_db()
        job = self.queue(grant, key="bing-oauth-sync-1")
        self.calls = []
        with patch("integrations.bing_sync.bing_json", side_effect=self.oauth_fake()):
            self.assertTrue(execute_sync(job.pk))
        self.assertEqual(self.calls.count(("token", "refresh_token")), 1)
        grant.refresh_from_db()
        self.assertIsNone(grant.refresh_started_at)
        self.assertGreater(grant.expires_at, timezone.now() + timedelta(minutes=30))

    def test_consent_from_another_session_is_refused(self):
        from urllib.parse import parse_qs, urlsplit
        from .bing_auth import begin_consent, complete_consent
        from django.core.exceptions import PermissionDenied
        url = begin_consent(project=self.project, actor=self.owner, origin=ORIGIN, session_key="B" * 32)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("integrations.bing_auth.bing_json", side_effect=AssertionError("no network")), self.assertRaises(PermissionDenied):
            complete_consent(actor=self.owner, session_key="C" * 32, state=state, callback_url=self.callback, code="code-1234567")
