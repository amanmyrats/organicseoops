import json
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.cache import cache
from django.test import Client, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_send_to_delivery as base
from .models import SendToDelivery, SendToTaskTool, SendToWebhook
from .send_to_delivery import create_task_tool, create_webhook
from .test_send_to_task_tools import JIRA, TRELLO

HOOK = base.HOOK
SECRETS = ("jira-token-123456", "pm@example.com", "k" * 32, "T" * 64)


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

    def assertNoSecret(self, response):
        for secret in SECRETS:
            self.assertNotIn(secret, response.content.decode())

    def test_task_tools_are_added_by_managers_write_only_and_only_their_creator_sends(self):
        owner = self.client_for(self.owner)
        added = [self.post(owner, "task-tools/", body) for body in (JIRA, TRELLO)]
        self.assertEqual([row.status_code for row in added], [201, 201], added[0].content)
        for row in added:
            self.assertNoSecret(row)
        jira, trello = (row.json()["task_tool"] for row in added)
        self.assertEqual((jira["kind"], jira["host"], jira["project_key"], jira["issue_type_id"], jira["list_id"],
                          jira["state"], jira["connected_by_you"], jira["can_send"]),
                         ("jira", "team-one.atlassian.net", "SEO", "10001", "", "active", True, True))
        self.assertEqual((trello["host"], trello["list_id"], trello["can_send"]), ("trello.com", "a" * 24, True))
        # Hostile or incomplete input is a clean 400 and stores nothing.
        self.assertEqual([self.post(owner, "task-tools/", body).status_code for body in (
            {**TRELLO, "name": "\ud800"}, {"kind": "trello", "name": "x", "list_id": "a" * 24},
            {**TRELLO, "url": "https://x.example"}, {**JIRA, "credentials": "jira-token-123456"})], [400, 400, 400, 400])
        self.assertEqual(SendToTaskTool.objects.count(), 2)

        viewer, admin = base.make_user("send-api-tool-viewer@example.com"), base.make_user("send-api-tool-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        OrganizationMembership.objects.create(organization=self.organization, user=admin, role=MembershipRole.ADMIN)
        reader, other_manager = self.client_for(viewer), self.client_for(admin)
        seen = reader.get(self.base)
        self.assertNoSecret(seen)
        self.assertEqual([(row["id"], row["connected_by_you"], row["can_send"]) for row in seen.json()["task_tools"]],
                         [(trello["id"], False, False), (jira["id"], False, False)])
        shown = self.post(reader, "preview/", {"source_type": "finding", "source_id": self.finding.pk,
                                               "task_tool_id": trello["id"]})
        self.assertEqual((shown.status_code, shown.json()["task"]["kind"]), (200, "trello"))
        send = {"source_type": "finding", "source_id": self.finding.pk, "task_tool_id": trello["id"],
                "message_sha256": shown.json()["message_sha256"]}
        self.assertEqual([self.post(reader, path, body).status_code for path, body in (
            ("task-tools/", TRELLO), (f"task-tools/{trello['id']}/disable/", {}), ("deliveries/", send))], [403, 403, 403])
        # Another manager may not send with the owner's token.
        self.assertEqual([row["can_send"] for row in other_manager.get(self.base).json()["task_tools"]], [False, False])
        refused = self.post(other_manager, "deliveries/", send)
        self.assertEqual(refused.status_code, 409)
        self.assertIn("Only the person who added this destination", refused.content.decode())
        self.assertEqual(self.post(owner, "deliveries/", {**send, "webhook_id": 1}).status_code, 400)
        self.assertFalse(SendToDelivery.objects.exists())

        accepted = self.post(owner, "deliveries/", send)
        self.assertEqual(accepted.status_code, 202, accepted.content)
        row = accepted.json()["delivery"]
        self.assertEqual((row["destination_type"], row["host"], row["task_tool_id"], row["task_tool_name"],
                          row["webhook_id"], row["github_grant_id"], row["item_key"], row["item_url"], row["state"]),
                         ("trello_task", "trello.com", trello["id"], "Fix list", None, None, None, None, "queued"))
        self.assertEqual(self.dispatch.call_count, 1)
        log = owner.get(self.base)
        self.assertNoSecret(log)
        self.assertEqual([item["task_tool_id"] for item in log.json()["deliveries"]], [trello["id"]])
        disabled = self.post(owner, f"task-tools/{jira['id']}/disable/", {})
        self.assertEqual((disabled.status_code, disabled.json()["task_tool"]["state"],
                          disabled.json()["task_tool"]["can_send"]), (200, "disabled", False))
        self.assertEqual([row["state"] for row in owner.get(self.base).json()["task_tools"]], ["active", "disabled"])

    def test_other_projects_task_tools_are_not_found_or_listed(self):
        stranger = base.make_user("send-api-tool-stranger@example.com")
        other_org = create_organization(user=stranger, name="Other tool API org")
        other = create_project(organization=other_org, user=stranger, name="Other tool API project",
                               canonical_origin="https://other-tool-api.example.com")
        theirs = create_task_tool(project=other, actor=stranger, **TRELLO)
        owner = self.client_for(self.owner)
        foreign = f"/api/organizations/{other_org.pk}/projects/{other.pk}/send-to/"
        self.assertEqual(owner.post(foreign + "task-tools/", data=json.dumps(TRELLO), content_type="application/json",
                                    HTTP_X_CSRFTOKEN=owner.cookies["csrftoken"].value).status_code, 404)
        self.assertEqual(owner.get(self.base).json()["task_tools"], [])
        self.assertEqual(self.post(owner, f"task-tools/{theirs.pk}/disable/", {}).status_code, 404)
        self.assertEqual(self.post(owner, "preview/", {"source_type": "finding", "source_id": self.finding.pk,
                                                       "task_tool_id": theirs.pk}).status_code, 404)
        self.assertEqual(self.post(owner, "deliveries/", {"source_type": "finding", "source_id": self.finding.pk,
                         "task_tool_id": theirs.pk, "message_sha256": "0" * 64}).status_code, 404)
        self.assertEqual((SendToTaskTool.objects.get(pk=theirs.pk).state, SendToTaskTool.objects.count(),
                          SendToDelivery.objects.count()), ("active", 1, 0))
