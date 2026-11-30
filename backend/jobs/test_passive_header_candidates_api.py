from unittest.mock import patch

from django.core.cache import cache
from django.db import connection, transaction
from django.test import Client, override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import passive_header_collection as collector
from . import test_passive_header_api as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "header-candidates-api"}})
class HeaderCandidateApiTests(TransactionTestCase):
    setUp = fixtures.PassiveHeaderApiTests.setUp
    verified = fixtures.PassiveHeaderApiTests.verified
    transport = fixtures.PassiveHeaderApiTests.transport
    post = fixtures.PassiveHeaderApiTests.post
    command = fixtures.PassiveHeaderApiTests.command

    def collected(self):
        job_id = self.post(data=self.command()).json()["job"]["id"]
        self.assertTrue(collector.execute_passive_header_collection(job_id, fetcher=self.transport()))
        self.path = self.base + f"{job_id}/candidates/"
        return job_id

    def test_genuine_private_get_preserves_original_facts_without_writes_or_collection(self):
        job_id = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            result = self.client.get(self.path, secure=True)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        report = result.json()["candidates"]
        self.assertEqual((report["job_id"], report["source_current"]), (job_id, True))
        self.assertEqual(report["collection"]["observed_at"], JobRun.objects.get(pk=job_id).output["observed_at"])
        self.assertTrue(report["candidates"])
        for private in (b"secret", b"nonce-private", self.challenge.encode()): self.assertNotIn(private, result.content)
        self.assertEqual(result["Cache-Control"], "private, no-store")
        self.assertEqual(result["X-Robots-Tag"], "noindex, nofollow")
        self.assertEqual(self.connection.request.call_count, 1)

    def test_exact_method_input_scope_roles_and_unavailable_originals_are_denied(self):
        job_id = self.collected()
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        self.assertEqual(self.client.get(self.path + "?family=tls", secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        self.assertEqual(self.client.post(self.path, "{}", content_type="application/json", secure=True,
            HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/").status_code, 405)
        self.assertEqual(self.client.head(self.path, secure=True).status_code, 405)
        for actor, status in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor)
            self.assertEqual(client.get(self.path, secure=True).status_code, status)
        for changes, status in (({"status": "failed"}, 403), ({"handler": "collect_passive_redirects"}, 403), ({"output": {}}, 409)):
            with transaction.atomic():
                JobRun.objects.filter(pk=job_id).update(**changes)
                result = self.client.get(self.path, secure=True)
                self.assertEqual(result.status_code, status, result.content)
                self.assertNotIn(b"cookies", result.content)
                transaction.set_rollback(True)
        foreign_path = self.path.replace(f"projects/{self.project.pk}/", "projects/9007199254740991/")
        self.assertEqual(self.client.get(foreign_path, secure=True).status_code, 404)

    def test_candidate_and_original_read_share_maintained_user_ip_budget_without_consuming_selection(self):
        self.collected()
        for limit in ("1/m/user", "1/m/ip"):
            cache.clear()
            with override_settings(ACCOUNT_RATE_LIMITS={"passive_header_read": limit}):
                self.assertEqual(self.client.get(self.path, secure=True).status_code, 200)
                self.assertEqual(self.client.get(self.base, secure=True).status_code, 429)
                self.assertEqual(self.client.get(self.path, secure=True).status_code, 429)
                self.assertEqual(self.post("selection/").status_code, 200)
