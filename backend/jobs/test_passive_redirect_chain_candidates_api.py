from unittest.mock import patch

from django.db import transaction
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_header_collection as lifecycle
from . import passive_redirect_chain_collection as collector
from . import test_passive_redirect_chain_api as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "chain-candidates-api"}})
class RedirectChainCandidateApiTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectChainApiTests.setUp
    verified = fixtures.PassiveRedirectChainApiTests.verified
    transport = fixtures.PassiveRedirectChainApiTests.transport
    post = fixtures.PassiveRedirectChainApiTests.post
    command = fixtures.PassiveRedirectChainApiTests.command

    def collected(self, key="chain-candidate-api", *, transport_data=None):
        queued = self.post(data=self.command(key)); self.assertEqual(queued.status_code, 202, queued.content)
        job_id = queued.json()["job"]["id"]; fetcher, self.connections, self.responses, *_ = self.transport(transport_data)
        with patch("socket.create_connection", side_effect=AssertionError("No real network")):
            self.assertTrue(collector.execute_passive_redirect_chain_collection(job_id, fetcher=fetcher))
        self.path = self.base + f"{job_id}/candidates/"; return job_id

    def test_exact_bodyless_method_ids_roles_tenant_fixed_family_failed_no_premature_metadata(self):
        job_id = self.collected()
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        for query in ("?family=headers", "?job_id=1", "?extra=x"):
            self.assertEqual(self.client.get(self.path + query, secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        self.assertEqual(self.post(f"{job_id}/candidates/", {}).status_code, 405); self.assertEqual(self.client.head(self.path, secure=True).status_code, 405)
        for actor, status in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor)
            with patch.object(lifecycle, "_read_metadata", side_effect=AssertionError("No premature unauthorized pin")):
                self.assertEqual(client.get(self.path, secure=True).status_code, status)
        for family in ("headers", "tls", "resources", "redirects"):
            with patch.object(lifecycle, "_read_metadata", side_effect=AssertionError("No premature wrong-family pin")):
                self.assertEqual(self.client.get(self.path.replace("passive-redirect-chain", "passive-" + family), secure=True).status_code, 403)
        for changes in ({"status": "failed"}, {"handler": "collect_passive_http_redirects"}, {"handler": "collect_passive_headers"}):
            with transaction.atomic():
                JobRun.objects.filter(pk=job_id).update(**changes)
                with patch.object(lifecycle, "_read_metadata", side_effect=AssertionError("No premature failed or family pin")):
                    self.assertEqual(self.client.get(self.path, secure=True).status_code, 403)
                transaction.set_rollback(True)
        for path in (self.path.replace(f"projects/{self.project.pk}/", "projects/9007199254740991/"), self.path.replace(f"/{job_id}/candidates/", "/9007199254740992/candidates/")):
            self.assertIn(self.client.get(path, secure=True).status_code, {400, 404})
