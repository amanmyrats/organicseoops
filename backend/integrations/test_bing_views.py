import json
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import Client, TransactionTestCase, override_settings

from jobs.models import JobRun
from tenancy.models import MembershipRole, OrganizationMembership, Project
from . import test_bing as fixtures
from .bing_models import BingWebmasterGrant

KEY = "A" * 32


@override_settings(**fixtures.BingSyncTests._overridden_settings)
class BingViewTests(TransactionTestCase):
    setUp_sync = fixtures.BingSyncTests.setUp
    fake = fixtures.BingSyncTests.fake
    connect = fixtures.BingSyncTests.connect

    def setUp(self):
        self.setUp_sync()
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/bing/"
        self.viewer = get_user_model().objects.create_user("bing-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer, role=MembershipRole.VIEWER)
        self.stranger = get_user_model().objects.create_user("bing-stranger@example.com", password="test-password")

    def client_for(self, user):
        client = Client(enforce_csrf_checks=False); client.force_login(user)
        return client

    def post(self, client, path, body, base=None):
        return client.post((base or self.base) + path, data=json.dumps(body), content_type="application/json", secure=True)

    def test_grants_are_scoped_and_never_return_credentials(self):
        self.connect()
        owner = self.client_for(self.owner).get(self.base + "grants/", secure=True)
        self.assertEqual(owner.status_code, 200)
        self.assertNotIn(KEY, owner.content.decode())
        self.assertNotIn("encrypted", owner.content.decode())
        self.assertEqual((owner.json()["can_manage"], len(owner.json()["grants"])), (True, 1))
        self.assertFalse(self.client_for(self.viewer).get(self.base + "grants/", secure=True).json()["can_manage"])
        self.assertIn(self.client_for(self.stranger).get(self.base + "grants/", secure=True).status_code, {403, 404})

    def test_api_key_connection_requires_recent_reauthentication_and_hides_the_key(self):
        body = {"origin": fixtures.ORIGIN, "api_key": KEY}
        with patch("integrations.bing_auth.bing_json", side_effect=AssertionError("no network")):
            self.assertEqual(self.post(self.client_for(self.owner), "api-key/", body).status_code, 403)
        with patch("tenancy.services.did_recently_authenticate", return_value=True), \
                patch("integrations.bing_auth.bing_json", side_effect=self.fake()):
            self.assertEqual(self.post(self.client_for(self.viewer), "api-key/", body).status_code, 403)
            response = self.post(self.client_for(self.owner), "api-key/", body)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertNotIn(KEY, response.content.decode())

    def test_disconnect_and_sync_are_bound_to_the_url_project_and_manager_access(self):
        grant = self.connect()
        other = Project.objects.create(organization=self.organization, name="Other Bing project",
            canonical_origin="https://other-bing.example.invalid")
        other_base = f"/api/organizations/{self.organization.pk}/projects/{other.pk}/bing/"
        path, body = f"grants/{grant.pk}/disconnect/", {"revision": grant.revision}
        with patch("integrations.bing_auth.bing_json", side_effect=AssertionError("no network")):
            self.assertEqual(self.post(self.client_for(self.owner), path, body, other_base).status_code, 403)
            for user in (self.viewer, self.stranger):
                with self.subTest(user=user.email):
                    self.assertIn(self.post(self.client_for(user), path, body).status_code, {403, 404})
        self.assertEqual(BingWebmasterGrant.objects.get(pk=grant.pk).state, "active")
        sync = {"grant_id": grant.pk, "revision": grant.revision, "date_start": self.day.isoformat(),
            "date_end": self.day.isoformat(), "request_key": "bing-view-sync-1"}
        with patch("jobs.tasks.sync_bing_task.apply_async"):
            self.assertIn(self.post(self.client_for(self.viewer), "sync/", sync).status_code, {403, 404})
            self.assertEqual(JobRun.objects.filter(project=self.project).count(), 0)
            response = self.post(self.client_for(self.owner), "sync/", sync)
        self.assertEqual(response.status_code, 202, response.content)
        listing = self.client_for(self.viewer).get(self.base + "sync/", secure=True)
        self.assertEqual([row["id"] for row in listing.json()["jobs"]], [response.json()["job"]["id"]])
        self.assertEqual(self.client_for(self.owner).get(self.base + "sync/?before=0", secure=True).status_code, 409)
