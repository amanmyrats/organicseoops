from unittest.mock import patch

from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as lifecycle
from . import competitor_page_dates_collection as collection, test_competitor_page_dates_api as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "date-candidates-api"}})
class CompetitorDateCandidateApiTests(TransactionTestCase):
    setUp = fixtures.CompetitorPageDatesApiTests.setUp
    transport = fixtures.CompetitorPageDatesApiTests.transport
    fetcher = fixtures.CompetitorPageDatesApiTests.fetcher
    HTML = fixtures.CompetitorPageDatesApiTests.HTML
    post = fixtures.CompetitorPageDatesApiTests.post
    command = fixtures.CompetitorPageDatesApiTests.command
    revoke = fixtures.CompetitorPageDatesApiTests.revoke

    def collected(self, body=None):
        job_id = self.post(data=self.command()).json()["job"]["id"]
        self.assertTrue(collection.execute_competitor_page_dates_collection(job_id,
            fetcher=self.fetcher(**({"body": body} if body is not None else {}))))
        return JobRun.objects.get(pk=job_id)

    def get(self, job, suffix="", *, client=None):
        return (client or self.client).get(self.base + f"{job.pk}/candidates/" + suffix, secure=True)

    def test_unavailable_originals_are_whole_null_and_bad_private_readbacks_are_not_results(self):
        job = self.collected(b"<title>Unclosed")
        response = self.get(job)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIsNone(response.json()["candidates"]["candidates"])
        with patch.object(lifecycle, "read_project_artifact", return_value=b"{}"):
            response = self.get(job)
        self.assertEqual(response.status_code, 409)
        self.assertNotIn("candidates", response.json())
