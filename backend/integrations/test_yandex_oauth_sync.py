from datetime import date, timedelta
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from jobs.models import JobStatus
from tenancy.services import create_organization, create_project
from .yandex_models import YandexOAuthApplication, YandexOAuthGrant
from .yandex_oauth import begin_consent, complete_consent, seal, verified_host
from .yandex_sync import execute_sync, parse_history, queue_sync
from .yandex_transport import YandexError

ORIGIN = "https://yandex.example.com"
HOST = "https:yandex.example.com:443"
CALLBACK = "https://app.example.com/api/integrations/yandex/oauth/callback/"
SESSION = "y" * 32


def history(day, shows=100, clicks=7):
    stamp = f"{day.isoformat()}T00:00:00,000+0300"
    return {"indicators": {"TOTAL_SHOWS": [{"date": stamp, "value": shows}], "TOTAL_CLICKS": [{"date": stamp, "value": clicks}],
        "AVG_SHOW_POSITION": [{"date": stamp, "value": 4.2}]}}


class YandexParserTests(TransactionTestCase):
    def test_verified_host_requires_exact_origin_and_matching_mirror(self):
        hosts = {"hosts": [{"verified": True, "ascii_host_url": ORIGIN + "/", "host_id": HOST}]}
        self.assertEqual(verified_host(hosts, origin=ORIGIN), HOST)
        for bad in ({"hosts": [{"verified": False, "ascii_host_url": ORIGIN + "/", "host_id": HOST}]},
                    {"hosts": [{"verified": True, "ascii_host_url": ORIGIN + "/", "host_id": "https:other.example.com:443"}]},
                    {"hosts": [{"verified": True, "ascii_host_url": ORIGIN + "/", "host_id": HOST,
                                "main_mirror": {"ascii_host_url": "https://mirror.example.com/"}}]}):
            with self.subTest(bad=str(bad)[:80]), self.assertRaises(YandexError):
                verified_host(bad, origin=ORIGIN)

    def test_history_keeps_missing_indicators_null_and_rejects_fractional_totals(self):
        day = date(2026, 10, 1)
        rows, complete = parse_history(history(day), start=day, end=day)
        self.assertEqual((rows[0]["TOTAL_SHOWS"], rows[0]["AVG_SHOW_POSITION"], rows[0]["AVG_CLICK_POSITION"], complete),
            (100, "4.2", None, True))
        rows, complete = parse_history(history(day), start=day, end=day + timedelta(days=1))
        self.assertFalse(complete)
        with self.assertRaises(YandexError):
            parse_history(history(day, shows=1.5), start=day, end=day)
        with self.assertRaises(YandexError):
            parse_history({"indicators": {"UNKNOWN": []}}, start=day, end=day)


@override_settings(YANDEX_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class YandexConsentSyncTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("yandex@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Yandex org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Yandex project", canonical_origin=ORIGIN)
        YandexOAuthApplication.objects.create(client_id="client-1", redirect_uri=CALLBACK, encrypted_secret=seal("application", "secret-1234"))
        self.day = timezone.now().date() - timedelta(days=3)
        self.calls = []

    def fake(self, overrides=None):
        def yandex_json(path, *, token=None, form=None, checkpoint, limit=262144):
            checkpoint(); self.calls.append(path.split("?")[0] if form is None else ("token", form["grant_type"]))
            if overrides and path.split("?")[0] in overrides:
                value = overrides[path.split("?")[0]]
                if isinstance(value, Exception):
                    raise value
                return value
            if form is not None:
                return {"token_type": "bearer", "expires_in": 3600, "access_token": "ACCESS" * 6, "refresh_token": "REFRESH" * 6,
                        "scope": "webmaster:hostinfo"}
            if path == "/v4/user":
                return {"user_id": 42}
            if path == "/v4/user/42/hosts":
                return {"hosts": [{"verified": True, "ascii_host_url": ORIGIN + "/", "host_id": HOST}]}
            if "/search-queries/all/history" in path:
                return history(self.day)
            raise AssertionError(path)
        return yandex_json

    def connect(self, overrides=None):
        url = begin_consent(project=self.project, actor=self.owner, origin=ORIGIN, session_key=SESSION)
        query = parse_qs(urlsplit(url).query)
        self.assertEqual((query["code_challenge_method"], query["force_confirm"]), (["S256"], ["yes"]))
        with patch("integrations.yandex_oauth.yandex_json", side_effect=self.fake(overrides)):
            return complete_consent(actor=self.owner, session_key=SESSION, state=query["state"][0], callback_url=CALLBACK, code="code-12345")

    def test_consent_binds_to_the_exact_verified_host(self):
        grant = self.connect()
        self.assertEqual((grant.state, grant.host_id, grant.user_id), ("active", HOST, "42"))
        self.assertNotIn("ACCESS", grant.encrypted_tokens)

    def test_consent_without_the_verified_host_keeps_tokens_pending_revocation(self):
        with self.assertRaises(YandexError):
            self.connect({"/v4/user/42/hosts": {"hosts": []}})
        self.assertEqual(YandexOAuthGrant.objects.get().state, "revocation_pending")

    def test_wrong_session_cannot_complete_consent(self):
        url = begin_consent(project=self.project, actor=self.owner, origin=ORIGIN, session_key=SESSION)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("integrations.yandex_oauth.yandex_json", side_effect=AssertionError("no network")), self.assertRaises(PermissionDenied):
            complete_consent(actor=self.owner, session_key="z" * 32, state=state, callback_url=CALLBACK, code="code-12345")

    def test_sync_refreshes_an_expiring_token_once_and_records_history(self):
        grant = self.connect()
        YandexOAuthGrant.objects.filter(pk=grant.pk).update(expires_at=timezone.now() + timedelta(minutes=1))
        grant.refresh_from_db()
        with patch("jobs.tasks.sync_yandex_task.apply_async"):
            job = queue_sync(project=self.project, actor=self.owner, grant_id=grant.pk, expected_revision=grant.revision,
                date_start=self.day.isoformat(), date_end=self.day.isoformat(), idempotency_key="yandex-sync-0001")
        self.calls = []
        with patch("integrations.yandex_sync.yandex_json", side_effect=self.fake()):
            self.assertTrue(execute_sync(job.pk))
        self.assertEqual(self.calls.count(("token", "refresh_token")), 1)
        job.refresh_from_db()
        self.assertEqual((job.status, job.output["rows"][0]["TOTAL_CLICKS"]), (JobStatus.SUCCEEDED, 7))
        grant.refresh_from_db()
        self.assertGreater(grant.expires_at, timezone.now() + timedelta(minutes=30))
