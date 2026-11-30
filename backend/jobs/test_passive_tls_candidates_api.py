from unittest.mock import patch

from django.core.cache import cache
from django.db import connection, transaction
from django.test import Client, override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership
from . import passive_tls_collection as collector
from . import test_passive_tls_api as fixtures
from .models import Finding, JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "tls-candidates-api"}})
class TLSCandidateApiTests(TransactionTestCase):
    setUp = fixtures.PassiveTLSApiTests.setUp
    verified = fixtures.PassiveTLSApiTests.verified
    transport = fixtures.PassiveTLSApiTests.transport
    post = fixtures.PassiveTLSApiTests.post
    command = fixtures.PassiveTLSApiTests.command

    def collected(self, key="tls-candidate-api", *, version="TLSv1.1", unknown_dates=False):
        queued = self.post(data=self.command(key)); self.assertEqual(queued.status_code, 202, queued.content)
        job_id = queued.json()["job"]["id"]; fetcher = self.transport()
        self.connection.sock.version.return_value = version
        if unknown_dates: self.connection.sock.getpeercert.side_effect = lambda: {}
        with patch("socket.create_connection", side_effect=AssertionError("No real network")):
            self.assertTrue(collector.execute_passive_tls_collection(job_id, fetcher=fetcher))
        self.path = self.base + f"{job_id}/candidates/"
        return job_id

    def test_genuine_current_original_get_is_read_only_private_no_handshake_or_materialization(self):
        job_id = self.collected()
        with patch("socket.create_connection", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            result = self.client.get(self.path, secure=True)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) for row in queries))
        report = result.json()["candidates"]
        self.assertEqual((report["job_id"], report["source_current"]), (job_id, True))
        self.assertEqual(report["collection"]["observed_at"], JobRun.objects.get(pk=job_id).output["observed_at"])
        self.assertEqual(report["candidates"], [{"detector": "negotiated_tlsv1_or_tlsv1_1_candidate", "evidence": {"version": "TLSv1.1"}}])
        self.assertFalse(Finding.objects.exists()); self.connection.connect.assert_called_once(); self.connection.request.assert_not_called()
        for raw in (b"private", b"subject", b"OCSP", self.challenge.encode(), self.owner.email.encode()): self.assertNotIn(raw, result.content)
        self.assertEqual(result["Cache-Control"], "private, no-store"); self.assertEqual(result["X-Robots-Tag"], "noindex, nofollow")

    def test_fixed_method_input_roles_tenant_family_and_failed_originals_deny(self):
        job_id = self.collected()
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        for query in ("?family=headers", "?job_id=1", "?extra=x"):
            self.assertEqual(self.client.get(self.path + query, secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        self.assertEqual(self.post(f"{job_id}/candidates/", {}).status_code, 405)
        self.assertEqual(self.client.head(self.path, secure=True).status_code, 405)
        for actor, status in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor); self.assertEqual(client.get(self.path, secure=True).status_code, status)
        for changes, status in (({"status": "failed"}, 403), ({"handler": "collect_passive_headers"}, 403),
            ({"handler": "collect_passive_resources"}, 403), ({"handler": "collect_passive_redirects"}, 403), ({"output": {}}, 409)):
            with transaction.atomic():
                JobRun.objects.filter(pk=job_id).update(**changes)
                self.assertEqual(self.client.get(self.path, secure=True).status_code, status)
                transaction.set_rollback(True)
        for family in ("headers", "resources"):
            self.assertEqual(self.client.get(self.path.replace("passive-tls", f"passive-{family}"), secure=True).status_code, 403)
        self.assertEqual(self.client.get(self.path.replace(f"projects/{self.project.pk}/", "projects/9007199254740991/"), secure=True).status_code, 404)

    def test_original_tls_read_user_ip_budget_is_shared_with_history_not_header_resource_or_selection(self):
        self.collected()
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")
        other = Client(); other.force_login(self.member)
        for limit in ("1/m/user", "1/m/ip"):
            cache.clear()
            with override_settings(ACCOUNT_RATE_LIMITS={"passive_tls_read": limit}):
                self.assertEqual(self.client.get(self.path, secure=True).status_code, 200)
                self.assertEqual(self.client.get(self.base, secure=True).status_code, 429)
                self.assertEqual(self.client.get(self.path, secure=True).status_code, 429)
                if limit.endswith("ip"): self.assertEqual(other.get(self.path, secure=True).status_code, 429)
                for family in ("headers", "resources"):
                    self.assertEqual(self.client.get(self.base.replace("passive-tls", f"passive-{family}"), secure=True).status_code, 200)
                self.assertEqual(self.post("selection/").status_code, 200)
