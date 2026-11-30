
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationTrial
from . import passive_resource_collection as collector
from . import test_passive_resource_api as fixtures
from . import test_passive_header_findings_api as header_checks


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "resource-findings-api"}})
class ResourceFindingApiTests(TransactionTestCase):
    setUp = fixtures.PassiveResourceApiTests.setUp
    verified = fixtures.PassiveResourceApiTests.verified
    transport = fixtures.PassiveResourceApiTests.transport
    post = fixtures.PassiveResourceApiTests.post
    command = fixtures.PassiveResourceApiTests.command

    def collected(self, body=None, key="resource-finding-api"):
        job_id = self.post(data=self.command(key)).json()["job"]["id"]
        self.assertTrue(collector.execute_passive_resource_collection(job_id, fetcher=self.transport(body=body)))
        self.suffix = f"{job_id}/findings/"; self.path = self.base + self.suffix
        return job_id

    def save(self, digest):
        return self.post(self.suffix, {"candidate_digest": digest})

    test_methods_csrf_strict_json_digest_query_and_scope = header_checks.HeaderFindingApiTests.test_methods_csrf_strict_json_digest_query_and_scope
