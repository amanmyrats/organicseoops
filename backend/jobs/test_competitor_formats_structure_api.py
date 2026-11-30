
from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_formats_structure as fixtures, test_competitor_reference_structure_api as api_fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "formats-structure-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorFormatsStructureApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorFormatsStructureTests.setUp
    transport = fixtures.CompetitorFormatsStructureTests.transport
    fetcher = fixtures.CompetitorFormatsStructureTests.fetcher
    HTML = fixtures.CompetitorFormatsStructureTests.HTML
    collected = fixtures.CompetitorFormatsStructureTests.collected

    def pair(self):
        cache.clear()
        first, second = fixtures.CompetitorFormatsStructureTests.pair(self)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-page-formats/structure/"
        self.query = f"?first_job_id={first.pk}&second_job_id={second.pk}"
        self.client.force_login(self.admin)
        return first, second

    test_bodyless_get_canonical_distinct_ids_exact_scope_and_methods = api_fixtures.CompetitorReferenceStructureApiTests.test_bodyless_get_canonical_distinct_ids_exact_scope_and_methods
