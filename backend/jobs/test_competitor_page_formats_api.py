
from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import test_competitor_api as root_fixtures, test_competitor_page_formats_collection as page_fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-page-formats-api"}})
class CompetitorPageFormatsApiTests(TransactionTestCase):
    transport = root_fixtures.CompetitorApiTests.transport
    fetcher = page_fixtures.CompetitorPageFormatsCollectionTests.fetcher
    HTML = page_fixtures.CompetitorPageFormatsCollectionTests.HTML
    revoke = root_fixtures.CompetitorApiTests.revoke
    post = root_fixtures.CompetitorApiTests.post
    command = root_fixtures.CompetitorApiTests.command

    def setUp(self):
        root_fixtures.CompetitorApiTests.setUp(self)
        self.root_data = dict(self.data)
        self.data["url"] = self.data["origin"] + "/selected/article"
        self.root_base = self.base
        self.base = self.base.replace("competitor-roots/", "competitor-page-formats/")

    def test_four_page_budgets_are_independent_of_each_other_all_three_roots_and_shared_ip(self):
        command = self.command()
        job_id = self.post(data=command).json()["job"]["id"]
        other = Client(); other.force_login(self.admin)
        actions = ("read", "selection", "request", "cancel")
        limits = {f"{family}_{action}": "1/h/ip" for family in ("competitor_root", "competitor_schema_root", "competitor_links_root", "competitor_page", "competitor_page_headings", "competitor_page_destinations", "competitor_page_dates", "competitor_page_formats") for action in actions}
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
        self.assertTrue(all(f"competitor_page_formats_{action}" in settings.ACCOUNT_RATE_LIMITS for action in actions))
