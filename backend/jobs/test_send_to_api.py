import json
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.cache import cache
from django.test import Client, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_send_to_delivery as base
from .models import SendToDelivery, SendToWebhook
from .send_to_delivery import create_webhook

HOOK = base.HOOK


@override_settings(STORAGES=TEST_STORAGES, SEND_TO_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class SendToApiTests(TransactionTestCase):
    def setUp(self):
        cache.clear()  # the send_to write budget must not leak between tests or runs
        dispatch = patch("jobs.send_to_delivery.dispatch")
        self.dispatch = dispatch.start()
        self.addCleanup(dispatch.stop)
        self.owner = base.make_user("send-api-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Send API org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Send API project",
                                      canonical_origin="https://send-api.example.com")
        self.finding, self.action = base.SendToDeliveryTests.sources(None, self.project, self.owner)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/send-to/"

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def post(self, client, path, body):
        return client.post(self.base + path, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def add_webhook(self, client):
        created = self.post(client, "webhooks/", {"name": "Team hook", "url": HOOK})
        self.assertEqual(created.status_code, 201, created.content)
        return created.json()

    def test_viewer_reads_and_previews_but_every_write_is_forbidden(self):
        owner = self.client_for(self.owner)
        created = self.add_webhook(owner)
        self.assertTrue(len(created["secret"]) >= 32 and created["webhook"]["host"] == "hooks.example.com")
        self.assertNotIn("tokenpart", json.dumps(created))
        # Hostile input is a clean 400, never a server error or a stored row.
        self.assertEqual([self.post(owner, "webhooks/", body).status_code for body in (
            {"name": "\ud800", "url": HOOK}, {"name": "Hook", "url": "https://[::1"},
            {"name": "Hook", "url": "https://hooks.example.com:abc/x"})], [400, 400, 400])
        self.assertEqual(SendToWebhook.objects.count(), 1)
        viewer = base.make_user("send-api-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        reader = self.client_for(viewer)
        overview = reader.get(self.base)
        self.assertEqual(overview.status_code, 200)
        self.assertEqual((overview.json()["can_manage"], [row["host"] for row in overview.json()["webhooks"]]),
                         (False, ["hooks.example.com"]))
        self.assertNotIn(created["secret"], overview.content.decode())  # the secret is shown once, at creation
        self.assertNotIn("tokenpart", overview.content.decode())
        self.assertTrue(owner.get(self.base).json()["can_manage"])
        shown = self.post(reader, "preview/", {"source_type": "finding", "source_id": self.finding.pk})
        self.assertEqual(shown.status_code, 200)
        webhook_id = created["webhook"]["id"]
        writes = [("webhooks/", {"name": "Mine", "url": HOOK}), (f"webhooks/{webhook_id}/disable/", {}),
                  ("deliveries/", {"source_type": "finding", "source_id": self.finding.pk, "webhook_id": webhook_id,
                                   "message_sha256": shown.json()["message_sha256"]})]
        self.assertEqual([self.post(reader, path, body).status_code for path, body in writes], [403, 403, 403])
        self.assertEqual((SendToWebhook.objects.filter(state="active").count(), SendToDelivery.objects.count()), (1, 0))
        self.assertEqual(self.post(owner, f"webhooks/{webhook_id}/disable/", {}).json()["webhook"]["state"], "disabled")

    def test_other_projects_and_their_endpoints_and_sources_are_not_found(self):
        stranger = base.make_user("send-api-stranger@example.com")
        other_org = create_organization(user=stranger, name="Other send API org")
        other = create_project(organization=other_org, user=stranger, name="Other send API project",
                               canonical_origin="https://other-send-api.example.com")
        other_finding, _ = base.SendToDeliveryTests.sources(None, other, stranger)
        theirs, _ = create_webhook(project=other, actor=stranger, name="Theirs", url=HOOK)
        owner = self.client_for(self.owner)
        foreign = f"/api/organizations/{other_org.pk}/projects/{other.pk}/send-to/"
        self.assertEqual(owner.get(foreign).status_code, 404)
        self.assertEqual(owner.post(foreign + "webhooks/", data=json.dumps({"name": "x", "url": HOOK}),
                                    content_type="application/json",
                                    HTTP_X_CSRFTOKEN=owner.cookies["csrftoken"].value).status_code, 404)
        mine = self.add_webhook(owner)["webhook"]["id"]
        shown = self.post(owner, "preview/", {"source_type": "finding", "source_id": self.finding.pk}).json()
        self.assertEqual(self.post(owner, "preview/", {"source_type": "finding", "source_id": other_finding.pk})
                         .status_code, 404)
        self.assertEqual(self.post(owner, f"webhooks/{theirs.pk}/disable/", {}).status_code, 404)
        self.assertEqual(self.post(owner, "deliveries/", {"source_type": "finding", "source_id": self.finding.pk,
                         "webhook_id": theirs.pk, "message_sha256": shown["message_sha256"]}).status_code, 404)
        self.assertEqual(self.post(owner, "deliveries/", {"source_type": "finding", "source_id": other_finding.pk,
                         "webhook_id": mine, "message_sha256": shown["message_sha256"]}).status_code, 404)
        self.assertEqual((SendToWebhook.objects.get(pk=theirs.pk).state, SendToDelivery.objects.count()), ("active", 0))

    def test_duplicate_send_is_one_delivery_and_a_stale_preview_is_a_conflict(self):
        owner = self.client_for(self.owner)
        webhook_id = self.add_webhook(owner)["webhook"]["id"]
        shown = self.post(owner, "preview/", {"source_type": "action", "source_id": self.action.pk}).json()
        body = {"source_type": "action", "source_id": self.action.pk, "webhook_id": webhook_id,
                "message_sha256": shown["message_sha256"]}
        first, again = self.post(owner, "deliveries/", body), self.post(owner, "deliveries/", body)
        self.assertEqual((first.status_code, again.status_code), (202, 202))
        self.assertEqual(first.json()["delivery"]["id"], again.json()["delivery"]["id"])
        self.assertEqual((SendToDelivery.objects.count(), self.dispatch.call_count), (1, 1))
        self.assertEqual(first.json()["delivery"]["state"], "queued")
        self.assertNotIn("tokenpart", first.content.decode())
        stale = self.post(owner, "deliveries/", {**body, "message_sha256": "0" * 64})
        self.assertEqual(stale.status_code, 409)
        queued = first.json()["delivery"]["id"]
        self.assertEqual(self.post(owner, "deliveries/", {**body, "resend_of": queued}).status_code, 409)
        self.assertEqual(self.post(owner, "deliveries/", {**body, "extra": 1}).status_code, 400)
        log = owner.get(self.base).json()
        self.assertEqual(([row["id"] for row in log["deliveries"]], log["has_more"]), ([queued], False))
