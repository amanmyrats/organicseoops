
from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_reference_structure as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "reference-structure-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorReferenceStructureApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorReferenceStructureTests.setUp
    transport = fixtures.CompetitorReferenceStructureTests.transport
    fetcher = fixtures.CompetitorReferenceStructureTests.fetcher
    HTML = fixtures.CompetitorReferenceStructureTests.HTML
    collected = fixtures.CompetitorReferenceStructureTests.collected

    def pair(self):
        cache.clear()
        first, second = fixtures.CompetitorReferenceStructureTests.pair(self)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-page-destinations/structure/"
        self.query = f"?first_job_id={first.pk}&second_job_id={second.pk}"
        self.client.force_login(self.admin)
        return first, second

    def test_bodyless_get_canonical_distinct_ids_exact_scope_and_methods(self):
        first, second = self.pair()
        invalid = ("", self.query + "&extra=1", self.query + f"&first_job_id={first.pk}",
            f"?first_job_id=0{first.pk}&second_job_id={second.pk}",
            f"?first_job_id=9007199254740992&second_job_id={second.pk}",
            f"?first_job_id={first.pk}&second_job_id={first.pk}",
            f"?previous_job_id={first.pk}&current_job_id={second.pk}")
        for query in invalid:
            with self.subTest(query=query):
                self.assertEqual(self.client.get(self.base + query, secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.base + self.query, b"{}", content_type="application/json", secure=True).status_code, 400)
        for method in ("POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"):
            response = self.client.generic(method, self.base + self.query, secure=True)
            self.assertEqual(response.status_code, 405)
            self.assertEqual(response["Allow"], "GET")
        self.assertEqual(Client().get(self.base + self.query, secure=True).status_code, 401)
        foreign = Client(); foreign.force_login(self.foreign)
        self.assertEqual(foreign.get(self.base + self.query, secure=True).status_code, 404)
        wrong = self.base.replace(f"projects/{self.project.pk}/", f"projects/{self.project.pk + 1}/")
        self.assertEqual(self.client.get(wrong + self.query, secure=True).status_code, 404)
        csrf = Client(enforce_csrf_checks=True); csrf.force_login(self.admin)
        self.assertEqual(csrf.post(self.base + self.query, {}, secure=True).status_code, 403)
