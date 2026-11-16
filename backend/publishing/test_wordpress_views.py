import json
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import Client, TransactionTestCase, override_settings

from tenancy.models import MembershipRole, OrganizationMembership
from . import test_wordpress as fixtures

PASSWORD = fixtures.PASSWORD


@override_settings(**fixtures.WordPressPublicationTests._overridden_settings)
class WordPressViewTests(TransactionTestCase):
    setUp_publication = fixtures.WordPressPublicationTests.setUp
    setUp_content = fixtures.WordPressPublicationTests.setUp_content
    record = fixtures.WordPressPublicationTests.record
    connect = fixtures.WordPressPublicationTests.connect

    def setUp(self):
        self.setUp_publication()
        self.base = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/wordpress/"
        self.viewer = get_user_model().objects.create_user("wp-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.viewer, role=MembershipRole.VIEWER)
        self.stranger = get_user_model().objects.create_user("wp-stranger@example.com", password="test-password")

    def client_for(self, user):
        client = Client(enforce_csrf_checks=False); client.force_login(user)
        return client

    def post(self, client, path, body):
        return client.post(self.base + path, data=json.dumps(body), content_type="application/json", secure=True)

    def test_overview_is_scoped_and_never_returns_credentials(self):
        self.connect()
        owner = self.client_for(self.owner).get(self.base, secure=True)
        self.assertEqual(owner.status_code, 200)
        self.assertNotIn(PASSWORD, owner.content.decode())
        self.assertNotIn("encrypted", owner.content.decode())
        self.assertTrue(owner.json()["can_manage"])
        viewer = self.client_for(self.viewer).get(self.base, secure=True).json()
        self.assertEqual((viewer["can_manage"], viewer["can_approve"]), (False, False))
        self.assertIn(self.client_for(self.stranger).get(self.base, secure=True).status_code, {403, 404})

    def test_connect_requires_recent_reauthentication_and_hides_the_password(self):
        body = {"site_url": self.site, "username": "author", "application_password": PASSWORD, "mode": "draft"}
        self.assertEqual(self.post(self.client_for(self.owner), "connect/", body).status_code, 403)
        with patch("tenancy.services.did_recently_authenticate", return_value=True), \
                patch("publishing.wordpress.wordpress_request", side_effect=fixtures.FakeSite()):
            response = self.post(self.client_for(self.owner), "connect/", body)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertNotIn(PASSWORD, response.content.decode())
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            self.assertEqual(self.post(self.client_for(self.viewer), "connect/", {**body, "mode": "draft"}).status_code, 403)

    def test_viewers_and_strangers_cannot_queue_publications(self):
        connection = self.connect()
        body = {"connection_id": connection.pk, "connection_revision": connection.revision, "content_revision_id": self.approved.pk,
            "target_status": "draft", "request_key": "wordpress-view-0001", "confirm_live": False}
        for user in (self.viewer, self.stranger):
            with self.subTest(user=user.email):
                self.assertIn(self.post(self.client_for(user), "publications/", body).status_code, {403, 404})
        with patch("publishing.wordpress.dispatch"):
            self.assertEqual(self.post(self.client_for(self.owner), "publications/", body).status_code, 202)
