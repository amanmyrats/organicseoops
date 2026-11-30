from unittest.mock import patch

from django.core.cache import cache
from django.db import transaction
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import Project
from . import passive_header_api as api
from . import test_passive_scheme_comparison as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "scheme-pair-api"}},
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveSchemeComparisonApiTests(TransactionTestCase):
    verified = fixtures.PassiveSchemeComparisonTests.verified
    transport = fixtures.PassiveSchemeComparisonTests.transport
    collected = fixtures.PassiveSchemeComparisonTests.collected

    def setUp(self):
        fixtures.PassiveSchemeComparisonTests.setUp(self)
        self.http = self.collected("http", "pair-api-http")
        self.https = self.collected("https", "pair-api-https", actor=self.member)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/passive-http-redirects/"
        self.url = self.base + f"comparison/?http_job_id={self.http.pk}&https_job_id={self.https.pk}"
        self.client.force_login(self.owner); cache.clear()

    def test_ineligible_either_job_denied_before_any_original_metadata_read(self):
        foreign = Project.objects.create(organization=self.organization, name="Foreign pair", canonical_origin="http://foreign.example.invalid")
        for job in (self.http, self.https):
            for changes in ({"project_id": foreign.pk}, {"handler": "collect_passive_headers"}, {"status": "failed"}):
                with self.subTest(job=job.pk, changes=changes), transaction.atomic():
                    JobRun.objects.filter(pk=job.pk).update(**changes)
                    with patch.object(api, "_metadata", wraps=api._metadata) as metadata:
                        response = self.client.get(self.url, secure=True)
                    self.assertEqual(response.status_code, 403, response.content)
                    self.assertNotIn("comparison", response.json())
                    metadata.assert_not_called()
                    transaction.set_rollback(True)
