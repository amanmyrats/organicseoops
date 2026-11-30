
from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership
from . import test_competitor_comparison as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-comparison-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorComparisonApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorComparisonTests.setUp
    queue = fixtures.CompetitorComparisonTests.queue
    transport = fixtures.CompetitorComparisonTests.transport
    collected = fixtures.CompetitorComparisonTests.collected

    def pair(self):
        cache.clear()
        before = self.collected("api-pair-before")
        after = self.collected("api-pair-after", b"<title>Different</title><h2>Other</h2>")
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-roots/comparison/"
        self.query = f"?previous_job_id={before.pk}&current_job_id={after.pk}"
        self.client.force_login(self.owner)
        return before, after

    def test_bodyless_canonical_distinct_query_only_and_current_scoped_source_denials(self):
        before, after = self.pair()
        for query in ("", "?previous_job_id=1", self.query + "&extra=1", self.query + f"&previous_job_id={before.pk}",
            f"?previous_job_id={before.pk}&current_job_id={before.pk}",
            "?previous_job_id=01&current_job_id=2", "?previous_job_id=+1&current_job_id=2",
            "?previous_job_id=true&current_job_id=2", "?previous_job_id=9007199254740992&current_job_id=2"):
            self.assertEqual(self.client.get(self.base + query, secure=True).status_code, 400, query)
        self.assertEqual(self.client.generic("GET", self.base + self.query, b"{}", content_type="application/json", secure=True).status_code, 400)
        self.assertEqual(self.client.post(self.base + self.query, {}, secure=True).status_code, 405)
        self.assertEqual(self.client.get(self.base + f"?previous_job_id={after.pk}&current_job_id={before.pk}", secure=True).status_code, 409)
        self.client.force_login(self.foreign); self.assertEqual(self.client.get(self.base + self.query, secure=True).status_code, 404)
        self.client.force_login(self.admin)
        OrganizationMembership.objects.filter(pk=self.membership.pk).update(role="viewer")
        self.assertEqual(self.client.get(self.base + self.query, secure=True).status_code, 403)
        OrganizationMembership.objects.filter(pk=self.membership.pk).update(role="admin")
        EmailAddress.objects.filter(user=self.admin).update(verified=False)
        self.assertEqual(self.client.get(self.base + self.query, secure=True).status_code, 403)
