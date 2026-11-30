from unittest.mock import patch

from cryptography.fernet import Fernet
from providers.performance_key import set_organization_performance_key
from providers.models import OrganizationPerformanceKey
from django.core.cache import cache
from django.db import transaction
from django.test import Client, override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from . import competitor_api as api
from . import test_competitor_api as root_fixtures, test_competitor_lab_collection as page_fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False, PERFORMANCE_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), GOOGLE_PERFORMANCE_API_KEY="",
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-lighthouse-api"}})
class CompetitorLabApiTests(TransactionTestCase):
    transport = root_fixtures.CompetitorApiTests.transport
    fetcher = page_fixtures.CompetitorLabCollectionTests.fetcher
    revoke = root_fixtures.CompetitorApiTests.revoke
    post = root_fixtures.CompetitorApiTests.post
    command = root_fixtures.CompetitorApiTests.command

    def setUp(self):
        root_fixtures.CompetitorApiTests.setUp(self)
        self.root_data = dict(self.data)
        self.data.update(url=self.data["origin"] + "/selected/article", strategy="mobile", provider_processing_permission=True)
        self.key = set_organization_performance_key(actor=self.owner, organization=self.organization, value="fixture_org_key_with_32_characters")
        self.root_base = self.base
        self.base = self.base.replace("competitor-roots/", "competitor-lighthouse/")

    def test_four_page_budgets_are_independent_of_each_other_all_three_roots_and_shared_ip(self):
        command = self.command()
        job_id = self.post(data=command).json()["job"]["id"]
        other = Client(); other.force_login(self.admin)
        actions = ("read", "selection", "request", "cancel")
        limits = {f"{family}_{action}": "1/h/ip" for family in ("competitor_root", "competitor_schema_root", "competitor_links_root", "competitor_page", "competitor_page_headings", "competitor_page_destinations", "competitor_page_dates", "competitor_lighthouse") for action in actions}
        cache.clear()
        with override_settings(ACCOUNT_RATE_LIMITS=limits):
            self.assertEqual(self.client.get(self.base, secure=True).status_code, 200)
            self.assertEqual(other.get(self.base, secure=True).status_code, 429)
            self.assertEqual(self.client.get(self.root_base, secure=True).status_code, 200)
            self.assertEqual(self.client.get(self.root_base.replace("competitor-roots/", "competitor-pages/"), secure=True).status_code, 200)
            self.assertEqual(self.client.get(self.root_base.replace("competitor-roots/", "competitor-schema-roots/"), secure=True).status_code, 200)
            self.assertEqual(self.client.get(self.root_base.replace("competitor-roots/", "competitor-links-roots/"), secure=True).status_code, 200)
            self.assertEqual(self.client.get(self.root_base.replace("competitor-roots/", "competitor-page-headings/"), secure=True).status_code, 200)
            self.assertEqual(self.post("selection/").status_code, 200)
            self.assertEqual(self.post("selection/").status_code, 429)
            self.assertEqual(self.post(data=command).status_code, 202)
            self.assertEqual(self.post(data=command).status_code, 429)
            self.assertEqual(self.post(f"{job_id}/", {}).status_code, 202)
            self.assertEqual(self.post(f"{job_id}/", {}).status_code, 429)
        from django.conf import settings
        self.assertTrue(all(f"competitor_lighthouse_{action}" in settings.ACCOUNT_RATE_LIMITS for action in actions))

    def test_preview_metadata_only_and_final_current_key_loss_denies(self):
        from . import competitor_lab_selection as selection
        with patch("providers.performance_key.google_performance_key", side_effect=AssertionError("No key resolution")), patch("jobs.competitor_lab_fetch.google_performance_key", side_effect=AssertionError("No producer key resolution")), patch("providers.performance_key._cipher", side_effect=AssertionError("No decryption")), patch("socket.getaddrinfo", side_effect=AssertionError("No DNS")):
            self.assertEqual(self.post("selection/").status_code, 200)
        original = api._response
        with transaction.atomic():
            def changed(data, *args, **kwargs):
                response = original(data, *args, **kwargs)
                if "selection" in data: OrganizationPerformanceKey.objects.filter(pk=self.key.pk).update(rotated_at=timezone.now())
                return response
            with patch.object(api, "_response", side_effect=changed): response = self.post("selection/")
            self.assertEqual(response.status_code, 403)
            self.assertNotIn(b'"performance_credential"', response.content)
            self.assertFalse(JobRun.objects.exists()); transaction.set_rollback(True)
        self.assertEqual(selection._reference(self.organization)["state"], "active")
