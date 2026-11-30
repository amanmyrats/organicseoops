import json

from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, Project
from . import passive_redirect_chain_collection as collection
from . import test_passive_redirect_chain_collection as fixtures
from . import test_passive_redirect_api as api_fixtures
from .models import JobRun


@override_settings(DEBUG=True, SECURE_SSL_REDIRECT=False, STORAGES=TEST_STORAGES,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-chain-api"}})
class PassiveRedirectChainApiTests(TransactionTestCase):
    verified = fixtures.PassiveRedirectChainCollectionTests.verified
    transport = fixtures.PassiveRedirectChainCollectionTests.transport
    post = api_fixtures.PassiveRedirectApiTests.post

    def setUp(self):
        fixtures.PassiveRedirectChainCollectionTests.setUp(self)
        self.client = Client(enforce_csrf_checks=True); self.client.force_login(self.owner)
        self.client.get("/_allauth/browser/v1/auth/session", secure=True)
        self.csrf = self.client.cookies["csrftoken"].value
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/passive-redirect-chain/"

    def command(self, key="chain-api-request"):
        preview = self.post("selection/"); self.assertEqual(preview.status_code, 200, preview.content)
        self.assertEqual(preview.json()["selection"]["method"], collection.METHOD)
        self.assertEqual(preview.json()["selection"]["binding"]["observations"], ["redirect_chain"])
        return {**self.data, "idempotency_key": key, "selection_digest": preview.json()["selection_digest"]}

    def collected(self):
        command = self.command(); response = self.post(data=command); self.assertEqual(response.status_code, 202, response.content)
        job_id = response.json()["job"]["id"]
        self.assertTrue(collection.execute_passive_redirect_chain_collection(job_id, fetcher=self.transport()[0]))
        return job_id, command

    def test_exact_named_permission_targets_csrf_duplicate_json_tenant_family_current_role_and_own_key(self):
        command = self.command()
        for changes in ({"collection_permission": 1}, {"observations": ["response_location"]}, {"target_urls": None},
            {"target_urls": [self.https + "/unselected"]}, {"handler": collection.HANDLER}, {"selection_digest": "a" * 64}):
            self.assertIn(self.post(data={**command, **changes}).status_code, (403, 409))
        families = ("passive-headers", "passive-tls", "passive-resources", "passive-redirects", "passive-http-redirects")
        for family in families:
            self.assertEqual(self.post(data=command, base=self.base.replace("passive-redirect-chain", family)).status_code, 409)
        self.assertEqual(self.client.post(self.base, json.dumps(command), content_type="application/json", secure=True).status_code, 403)
        self.assertEqual(Client().get(self.base, secure=True).status_code, 401)
        self.assertEqual(self.client.get(self.base + "selection/", secure=True).status_code, 405)
        self.assertEqual(self.post("?handler=collect_passive_redirects", command).status_code, 400)
        cache.clear()
        for body in ('{"url":"x","url":"y"}', '{', '[]', 'null', '{"url":NaN}', " " * 8193):
            self.assertEqual(self.client.post(self.base, body, content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/").status_code, 409)
        self.assertFalse(JobRun.objects.filter(handler=collection.HANDLER).exists())
        cache.clear(); job_id = self.post(data=command).json()["job"]["id"]
        for family in families:
            self.assertEqual(self.client.get(self.base.replace("passive-redirect-chain", family) + f"{job_id}/", secure=True).status_code, 403)
        other = Project.objects.create(organization=self.organization, name="Other scope", canonical_origin="http://other.example.invalid")
        self.assertEqual(self.client.get(self.base.replace(f"projects/{self.project.pk}/", f"projects/{other.pk}/") + f"{job_id}/", secure=True).status_code, 403)
        self.client.force_login(self.member); self.assertEqual(self.client.get(self.base, secure=True).status_code, 403)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")
        self.assertEqual(self.client.get(self.base + "?idempotency_key=" + command["idempotency_key"], secure=True).json()["jobs"], [])
