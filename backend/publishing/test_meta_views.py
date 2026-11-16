import json
from datetime import timedelta
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import MembershipRole, OrganizationMembership, Project
from . import test_meta_schedule as fixtures
from .meta_models import MetaConnection


@override_settings(**fixtures.MetaScheduleTests._overridden_settings)
class MetaViewTests(TransactionTestCase):
    setUp_schedule = fixtures.MetaScheduleTests.setUp
    setUp_content = fixtures.MetaScheduleTests.setUp_content
    record = fixtures.MetaScheduleTests.record

    def setUp(self):
        self.setUp_schedule()
        self.base = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/meta/"
        self.viewer = get_user_model().objects.create_user("meta-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.viewer, role=MembershipRole.VIEWER)
        self.stranger = get_user_model().objects.create_user("meta-stranger@example.com", password="test-password")

    def client_for(self, user):
        client = Client(enforce_csrf_checks=False); client.force_login(user)
        return client

    def post(self, client, path, body, base=None):
        return client.post((base or self.base) + path, data=json.dumps(body), content_type="application/json", secure=True)

    def test_overview_is_scoped_and_never_returns_tokens(self):
        owner = self.client_for(self.owner).get(self.base, secure=True)
        self.assertEqual(owner.status_code, 200)
        self.assertNotIn("P" * 40, owner.content.decode())
        self.assertNotIn("encrypted", owner.content.decode())
        self.assertEqual(owner.json()["connection"]["id"], self.connection.pk)
        self.assertEqual([row["id"] for row in owner.json()["approved_posts"]], [self.approved.pk])
        viewer = self.client_for(self.viewer).get(self.base, secure=True).json()
        self.assertEqual((viewer["can_manage"], viewer["can_approve"]), (False, False))
        self.assertIn(self.client_for(self.stranger).get(self.base, secure=True).status_code, {403, 404})
        self.assertEqual(self.client_for(self.owner).get(self.base + "?before=0", secure=True).status_code, 400)

    def test_page_selection_requires_recent_reauthentication(self):
        body = {"revision": self.connection.revision, "page_id": "9876543210"}
        response = self.post(self.client_for(self.owner), f"connections/{self.connection.pk}/select/", body)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(MetaConnection.objects.get(pk=self.connection.pk).revision, self.connection.revision)

    def test_connection_actions_are_bound_to_the_url_project_and_manager_access(self):
        other = Project.objects.create(organization=self.project.organization, name="Other Meta project",
            canonical_origin="https://other-meta.example.invalid")
        other_base = f"/api/organizations/{other.organization_id}/projects/{other.pk}/meta/"
        path, body = f"connections/{self.connection.pk}/disconnect/", {"revision": self.connection.revision}
        with patch("publishing.meta.graph_request", side_effect=AssertionError("no network")):
            self.assertEqual(self.post(self.client_for(self.owner), path, body, other_base).status_code, 403)
            for user in (self.viewer, self.stranger):
                with self.subTest(user=user.email):
                    self.assertEqual(self.post(self.client_for(user), path, body).status_code, 403)
        self.assertEqual(MetaConnection.objects.get(pk=self.connection.pk).state, "active")

    def test_only_approvers_can_schedule_and_act_on_schedules(self):
        body = {"connection_id": self.connection.pk, "connection_revision": self.connection.revision,
            "content_revision_id": self.approved.pk, "scheduled_for": (timezone.now() + timedelta(hours=2)).isoformat(),
            "timezone_name": "Europe/Istanbul", "request_key": "meta-view-schedule-1"}
        with patch("publishing.meta_schedule.dispatch"):
            for user in (self.viewer, self.stranger):
                with self.subTest(user=user.email):
                    self.assertIn(self.post(self.client_for(user), "schedules/", body).status_code, {403, 404})
            response = self.post(self.client_for(self.owner), "schedules/", body)
        self.assertEqual(response.status_code, 202, response.content)
        schedule_id = response.json()["schedule"]["id"]
        self.assertEqual(self.post(self.client_for(self.viewer), f"schedules/{schedule_id}/cancel/", {}).status_code, 403)
        self.assertEqual(self.post(self.client_for(self.owner), f"schedules/{schedule_id}/delete/", {}).status_code, 404)
