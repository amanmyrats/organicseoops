from unittest.mock import patch

from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import passive_tls_collection as collector
from . import test_passive_tls_api as fixtures
from . import test_passive_header_findings_api as header_checks


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "tls-findings-api"}})
class TLSFindingApiTests(TransactionTestCase):
    setUp = fixtures.PassiveTLSApiTests.setUp
    verified = fixtures.PassiveTLSApiTests.verified
    transport = fixtures.PassiveTLSApiTests.transport
    post = fixtures.PassiveTLSApiTests.post
    command = fixtures.PassiveTLSApiTests.command

    def collected(self, *, key="tls-finding-api", version="TLSv1.1", dates="outside"):
        job_id = self.post(data=self.command(key)).json()["job"]["id"]
        fetcher = self.transport(); self.connection.sock.version.return_value = version
        if dates == "outside":
            self.connection.sock.getpeercert.side_effect = lambda: {
                "notBefore": "Jan  1 00:00:00 2020 GMT", "notAfter": "Jan  1 00:00:00 2025 GMT"}
        elif dates == "unknown": self.connection.sock.getpeercert.side_effect = lambda: {}
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(collector.execute_passive_tls_collection(job_id, fetcher=fetcher))
        self.suffix = f"{job_id}/findings/"; self.path = self.base + self.suffix
        return job_id

    def save(self, digest):
        return self.post(self.suffix, {"candidate_digest": digest})

    test_methods_csrf_strict_json_digest_query_and_scope = header_checks.HeaderFindingApiTests.test_methods_csrf_strict_json_digest_query_and_scope