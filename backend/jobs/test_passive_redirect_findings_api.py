from unittest.mock import patch

from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_redirect_collection as collector
from . import test_passive_redirect_api as fixtures
from . import test_passive_header_findings_api as header_checks


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "redirect-findings-api"}})
class RedirectFindingApiTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectApiTests.setUp
    verified = fixtures.PassiveRedirectApiTests.verified
    transport = fixtures.PassiveRedirectApiTests.transport
    post = fixtures.PassiveRedirectApiTests.post
    command = fixtures.PassiveRedirectApiTests.command
    WIRE = fixtures.PassiveRedirectApiTests.WIRE

    def collected(self, *, key="redirect-finding-api", wire=None):
        queued = self.post(data=self.command(key)); self.assertEqual(queued.status_code, 202, queued.content)
        job_id = queued.json()["job"]["id"]; fetcher = self.transport(wire=self.WIRE if wire is None else wire)
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_redirect_collection(job_id, fetcher=fetcher))
        self.suffix = f"{job_id}/findings/"; self.path = self.base + self.suffix
        return job_id

    def save(self, digest):
        return self.post(self.suffix, {"candidate_digest": digest})

    test_methods_csrf_strict_json_digest_query_and_scope = header_checks.HeaderFindingApiTests.test_methods_csrf_strict_json_digest_query_and_scope
