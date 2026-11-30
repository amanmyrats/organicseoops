from datetime import timedelta
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.db import transaction
from django.test import Client, override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, OrganizationTrial, ProjectConfiguration
from . import competitor_api as api
from . import test_competitor_api as root_fixtures, test_competitor_schema_collection as schema_fixtures
from .models import JobCancellation, JobRun, UsageReservation


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-schema-api"}})
class CompetitorSchemaApiTests(TransactionTestCase):
    transport = root_fixtures.CompetitorApiTests.transport
    fetcher = schema_fixtures.CompetitorSchemaCollectionTests.fetcher
    HTML = schema_fixtures.CompetitorSchemaCollectionTests.HTML
    revoke = root_fixtures.CompetitorApiTests.revoke
    post = root_fixtures.CompetitorApiTests.post
    command = root_fixtures.CompetitorApiTests.command

    def setUp(self):
        root_fixtures.CompetitorApiTests.setUp(self)
        self.root_base = self.base
        self.base = self.base.replace("competitor-roots/", "competitor-schema-roots/")

    def test_four_schema_budgets_are_independent_of_each_other_original_root_and_shared_ip(self):
        command = self.command()
        job_id = self.post(data=command).json()["job"]["id"]
        other = Client(); other.force_login(self.admin)
        actions = ("read", "selection", "request", "cancel")
        limits = {f"{family}_{action}": "1/h/ip" for family in ("competitor_root", "competitor_schema_root") for action in actions}
        cache.clear()
        with override_settings(ACCOUNT_RATE_LIMITS=limits):
            self.assertEqual(self.client.get(self.base, secure=True).status_code, 200)
            self.assertEqual(other.get(self.base, secure=True).status_code, 429)
            self.assertEqual(self.client.get(self.root_base, secure=True).status_code, 200)
            self.assertEqual(self.post("selection/").status_code, 200)
            self.assertEqual(self.post("selection/").status_code, 429)
            self.assertEqual(self.post(data=command).status_code, 202)
            self.assertEqual(self.post(data=command).status_code, 429)
            self.assertEqual(self.post(f"{job_id}/", {}).status_code, 202)
            self.assertEqual(self.post(f"{job_id}/", {}).status_code, 429)
        from django.conf import settings
        self.assertTrue(all(f"competitor_schema_root_{action}" in settings.ACCOUNT_RATE_LIMITS for action in actions))

    def test_final_queue_metadata_then_original_source_cancel_commercial_and_serialization_rollback(self):
        original_metadata, original_response = api._metadata, api._response
        for family in ("schema", "root"):
            self.base = self.root_base.replace("competitor-roots/", "competitor-schema-roots/") if family == "schema" else self.root_base
            command = self.command("final-" + family)
            for loss in ("actor", "configuration", "cancel", "expiry", "verified"):
                with self.subTest(family=family, loss=loss), transaction.atomic():
                    clock, calls = [timezone.now()], [0]
                    deadline = clock[0] + timedelta(seconds=20)
                    OrganizationTrial.objects.filter(organization=self.organization).update(started_at=deadline-timedelta(days=30), ends_at=deadline)
                    def changed(job_id):
                        value = original_metadata(job_id); calls[0] += 1
                        if calls[0] == 2:
                            if loss == "actor": OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="admin")
                            elif loss == "configuration": ProjectConfiguration.objects.filter(pk=self.configuration.pk).update(competitor_origins=[self.data["origin"]])
                            elif loss == "cancel": JobCancellation.objects.create(job_id=job_id, requested_by=self.owner)
                            elif loss == "expiry": clock[0] = deadline
                            else: EmailAddress.objects.filter(user=self.owner).update(verified=False)
                        return value
                    with patch.object(api, "_metadata", side_effect=changed), patch("jobs.usage.timezone.now", side_effect=lambda: clock[0]), \
                        patch("jobs.tasks.execute_competitor_schema_collection_task.apply_async") as schema_dispatch, \
                        patch("jobs.tasks.execute_competitor_collection_task.apply_async") as root_dispatch:
                        response = self.post(data=command)
                    self.assertEqual(calls[0], 2)
                    self.assertEqual(response.status_code, 403, response.content)
                    self.assertFalse(JobRun.objects.exists()); self.assertFalse(UsageReservation.objects.exists())
                    schema_dispatch.assert_not_called(); root_dispatch.assert_not_called()
                    transaction.set_rollback(True)
        self.base = self.root_base.replace("competitor-roots/", "competitor-schema-roots/")
        command = self.command("serialize")
        with transaction.atomic():
            def changed_response(data, *args, **kwargs):
                response = original_response(data, *args, **kwargs)
                if "job" in data: self.revoke()
                return response
            with patch.object(api, "_response", side_effect=changed_response): response = self.post(data=command)
            self.assertEqual(response.status_code, 403)
            self.assertFalse(JobRun.objects.exists()); transaction.set_rollback(True)
