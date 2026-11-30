
from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_topics_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "topic-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorTopicsComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorTopicsComparisonTests.setUp
    queue = fixtures.CompetitorTopicsComparisonTests.queue
    transport = fixtures.CompetitorTopicsComparisonTests.transport
    input_data = fixtures.CompetitorTopicsComparisonTests.input_data
    queued = fixtures.CompetitorTopicsComparisonTests.queued
    response = fixtures.CompetitorTopicsComparisonTests.response
    execute = fixtures.CompetitorTopicsComparisonTests.execute

    def pair(self, **kwargs):
        cache.clear()
        sources, jobs = fixtures.CompetitorTopicsComparisonTests.pair(self, **kwargs)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-heading-topics/comparison/"
        self.query = f"?first_job_id={jobs[0].pk}&second_job_id={jobs[1].pk}"
        self.client = Client(); self.client.force_login(self.owner)
        return sources, jobs

    def test_bodyless_get_strict_canonical_distinct_topic_ids_methods_and_current_private_scope(self):
        sources, jobs = self.pair()
        for query in ("", self.query + "&extra=1", self.query + f"&first_job_id={jobs[0].pk}",
            f"?first_job_id=0{jobs[0].pk}&second_job_id={jobs[1].pk}", f"?first_job_id=9007199254740992&second_job_id={jobs[1].pk}",
            f"?first_job_id={jobs[0].pk}&second_job_id={jobs[0].pk}", self.query.replace("first_job_id", "previous_job_id")):
            self.assertEqual(self.client.get(self.base + query, secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.base + self.query, b"{}", content_type="application/json", secure=True).status_code, 400)
        for method in ("POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"):
            result = self.client.generic(method, self.base + self.query, secure=True)
            self.assertEqual(result.status_code, 405); self.assertEqual(result["Allow"], "GET")
        self.assertEqual(Client().get(self.base + self.query, secure=True).status_code, 401)
        self.client.force_login(self.foreign); self.assertEqual(self.client.get(self.base + self.query, secure=True).status_code, 404)
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get(self.base.replace(f"projects/{self.project.pk}/", f"projects/{self.project.pk + 1}/") + self.query, secure=True).status_code, 404)
        wrong = f"?first_job_id={sources[0].pk}&second_job_id={jobs[1].pk}"
        self.assertEqual(self.client.get(self.base + wrong, secure=True).status_code, 403)
        EmailAddress.objects.filter(user=self.owner).update(verified=False)
        self.assertEqual(self.client.get(self.base + self.query, secure=True).status_code, 403)
