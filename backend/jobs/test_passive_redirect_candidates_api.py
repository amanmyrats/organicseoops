from unittest.mock import patch

from django.db import connection, transaction
from django.test import Client, override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import passive_redirect_collection as collector
from . import test_passive_redirect_api as fixtures
from .models import Finding, JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "redirect-candidates-api"}})
class RedirectCandidateApiTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectApiTests.setUp
    verified = fixtures.PassiveRedirectApiTests.verified
    transport = fixtures.PassiveRedirectApiTests.transport
    post = fixtures.PassiveRedirectApiTests.post
    command = fixtures.PassiveRedirectApiTests.command
    WIRE = fixtures.PassiveRedirectApiTests.WIRE

    def collected(self, key="redirect-candidate-api", *, wire=None):
        queued = self.post(data=self.command(key)); self.assertEqual(queued.status_code, 202, queued.content)
        job_id = queued.json()["job"]["id"]; fetcher = self.transport(wire=self.WIRE if wire is None else wire)
        with patch("socket.create_connection", side_effect=AssertionError("No real network")):
            self.assertTrue(collector.execute_passive_redirect_collection(job_id, fetcher=fetcher))
        self.path = self.base + f"{job_id}/candidates/"
        return job_id

    def test_genuine_current_original_get_is_read_only_private_no_follow_or_materialization(self):
        job_id = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            result = self.client.get(self.path, secure=True)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        report = result.json()["candidates"]
        self.assertEqual((report["job_id"], report["source_current"]), (job_id, True))
        self.assertEqual(report["collection"]["observed_at"], JobRun.objects.get(pk=job_id).output["observed_at"])
        self.assertEqual(report["candidates"], [{"detector": "http_scheme_location_reference_candidate", "evidence": {
            "response_status": 302, "redirect_status": True, "location_state": "single_classified", "target_scheme": "http", "same_origin": False}}])
        self.assertFalse(Finding.objects.exists()); self.connection.request.assert_called_once()
        for raw in (b"private.invalid", b"secret=value", b"raw_location", self.challenge.encode(), self.owner.email.encode()): self.assertNotIn(raw, result.content)
        self.assertEqual(result["Cache-Control"], "private, no-store"); self.assertEqual(result["X-Robots-Tag"], "noindex, nofollow")

    def test_fixed_method_input_roles_tenant_family_and_failed_originals_deny(self):
        job_id = self.collected()
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        for query in ("?family=tls", "?job_id=1", "?extra=x"):
            self.assertEqual(self.client.get(self.path + query, secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        self.assertEqual(self.post(f"{job_id}/candidates/", {}).status_code, 405); self.assertEqual(self.client.head(self.path, secure=True).status_code, 405)
        for actor, status in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor); self.assertEqual(client.get(self.path, secure=True).status_code, status)
        for changes, status in (({"status": "failed"}, 403), ({"handler": "collect_passive_headers"}, 403),
            ({"handler": "collect_passive_resources"}, 403), ({"handler": "collect_passive_tls"}, 403), ({"output": {}}, 409)):
            with transaction.atomic():
                JobRun.objects.filter(pk=job_id).update(**changes)
                self.assertEqual(self.client.get(self.path, secure=True).status_code, status); transaction.set_rollback(True)
        for family in ("headers", "resources", "tls"):
            self.assertEqual(self.client.get(self.path.replace("passive-redirects", f"passive-{family}"), secure=True).status_code, 403)
        self.assertEqual(self.client.get(self.path.replace(f"projects/{self.project.pk}/", "projects/9007199254740991/"), secure=True).status_code, 404)
