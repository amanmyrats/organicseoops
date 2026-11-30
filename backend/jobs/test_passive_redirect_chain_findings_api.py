from datetime import timedelta

from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_passive_redirect_chain_persistence as fixtures
from . import test_passive_redirect_chain_api as api_fixtures
from . import test_passive_header_findings_api as header_checks


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "chain-finding-api"}})
class RedirectChainFindingApiTests(TransactionTestCase):
    verified = fixtures.PassiveRedirectChainFindingTests.verified
    queue = fixtures.PassiveRedirectChainFindingTests.queue
    post = api_fixtures.PassiveRedirectChainApiTests.post

    def setUp(self):
        fixtures.PassiveRedirectChainFindingTests.setUp(self)
        self.client = Client(enforce_csrf_checks=True); self.client.force_login(self.owner)
        self.client.get("/_allauth/browser/v1/auth/session", secure=True)
        self.csrf = self.client.cookies["csrftoken"].value
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/passive-redirect-chain/"

    def collected(self, key="chain-finding-api", **kwargs):
        job = fixtures.PassiveRedirectChainFindingTests.collected(self, key, **kwargs)
        self.suffix = f"{job.pk}/findings/"; self.path = self.base + self.suffix
        return job.pk

    def save(self, digest): return self.post(self.suffix, {"candidate_digest": digest})

    test_methods_csrf_strict_json_digest_query_and_scope = header_checks.HeaderFindingApiTests.test_methods_csrf_strict_json_digest_query_and_scope
