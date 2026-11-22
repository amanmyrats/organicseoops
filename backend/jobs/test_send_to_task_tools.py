"""C11.2a: Jira/Trello task tools (sealed personal credentials, checked targets) and their delivery rows."""
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_send_to_delivery as base
from .models import SendToDelivery, SendToTaskTool
from .send_to import (JIRA_SCHEMA, TRELLO_SCHEMA, delivery_key, jira_document, jira_issue_message,
                      trello_card_message)
from .send_to_delivery import (SendAuthority, close_organization_deliveries, create_task_tool, create_webhook,
                               delivery_payload, disable_task_tool, execute_delivery, message_digest, source_message,
                               unseal_task_tool)

JIRA = {"kind": "jira", "name": "SEO board", "site": "Team-One.atlassian.net", "project_key": "SEO",
        "issue_type_id": "10001", "credentials": {"email": "pm@example.com", "api_token": "jira-token-123456"}}
TRELLO = {"kind": "trello", "name": "Fix list", "list_id": "a" * 24,
          "credentials": {"api_key": "k" * 32, "token": "T" * 64}}
MESSAGE = {"schema": "organicseoops.send-to.v1", "source": {"type": "finding", "id": "7", "project_id": 3},
           "title": "SEO finding: @team #12 missing title", "body": "Subject: https://x.example/a\nping @admin ```x```",
           "facts": {}}


class TaskToolRendererTests(SimpleTestCase):
    def test_renderers_neutralise_mentions_and_wrap_the_jira_body_in_a_code_block(self):
        card = trello_card_message(MESSAGE)
        self.assertEqual((card["schema"], card["title"]), (TRELLO_SCHEMA, "SEO finding: ＠team ＃12 missing title"))
        self.assertNotIn("@", card["body"])
        self.assertNotIn("#", card["body"])
        self.assertIn("\n````\nSubject: https://x.example/a\nping ＠admin ```x```\n````\n", card["body"])
        issue = jira_issue_message(MESSAGE)
        self.assertEqual((issue["schema"], issue["title"], issue["body"]),
                         (JIRA_SCHEMA, card["title"], MESSAGE["body"]))
        document = jira_document(issue)
        self.assertEqual(document, jira_document(dict(issue)))  # deterministic
        self.assertEqual((document["type"], document["version"], [node["type"] for node in document["content"]]),
                         ("doc", 1, ["paragraph", "codeBlock"]))
        self.assertEqual(document["content"][1]["content"], [{"type": "text", "text": MESSAGE["body"]}])
        self.assertNotIn("marks", str(document))
        with self.assertRaises(ValidationError):
            jira_document(card)
        with self.assertRaises(ValidationError):
            trello_card_message({**MESSAGE, "title": " \n "})


@override_settings(STORAGES=TEST_STORAGES, SEND_TO_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class TaskToolTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.send_to_delivery.dispatch")
        dispatch.start()
        self.addCleanup(dispatch.stop)
        self.owner = base.make_user("task-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Task org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Task project",
                                      canonical_origin="https://task.example.com")
        self.finding, self.action = base.SendToDeliveryTests.sources(None, self.project, self.owner)

    def queued(self, tool, **changes):
        message = jira_issue_message(source_message(self.project, "finding", self.finding.pk))
        destination = f"{tool.kind}:{tool.pk}"
        return SendToDelivery.objects.create(**{**dict(project=self.project, task_tool=tool,
            task_tool_revision=tool.revision, destination=destination,
            delivery_key=delivery_key(self.project, message, destination), source_type="finding",
            source_id=self.finding.pk, message=message, message_sha256=message_digest(message), actor=self.owner),
            **changes})

    def test_task_tools_are_manager_only_checked_sealed_and_only_ever_disabled(self):
        jira = create_task_tool(project=self.project, actor=self.owner, **JIRA)
        trello = create_task_tool(project=self.project, actor=self.owner, **TRELLO)
        self.assertEqual((jira.site, jira.project_key, jira.list_id, jira.host),
                         ("team-one.atlassian.net", "SEO", "", "team-one.atlassian.net"))
        self.assertEqual((trello.site, trello.list_id, trello.host), ("", "a" * 24, "trello.com"))
        for tool, secret in ((jira, "jira-token-123456"), (trello, "T" * 64)):
            stored = SendToTaskTool.objects.filter(pk=tool.pk).values().get()
            self.assertTrue(stored["encrypted_credentials"].startswith("v1:"))
            self.assertNotIn(secret, str(stored))
        self.assertEqual(unseal_task_tool(jira), JIRA["credentials"])
        self.assertEqual(unseal_task_tool(trello), TRELLO["credentials"])
        viewer = base.make_user("task-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        with self.assertRaises(PermissionDenied):
            create_task_tool(project=self.project, actor=viewer, **TRELLO)
        with self.assertRaises(PermissionDenied):
            disable_task_tool(project=self.project, actor=viewer, task_tool_id=jira.pk)
        for bad in ({**JIRA, "site": "evil.example.com"}, {**JIRA, "site": "team.atlassian.net.evil.com"},
                    {**JIRA, "project_key": "seo"}, {**JIRA, "issue_type_id": "Bug"}, {**JIRA, "list_id": "a" * 24},
                    {**JIRA, "credentials": {"email": "a:b@example.com", "api_token": "jira-token-123456"}},
                    {**JIRA, "credentials": {"email": "pm@example.com", "api_token": "has space token"}},
                    {**JIRA, "credentials": TRELLO["credentials"]}, {**TRELLO, "site": "x.atlassian.net"},
                    {**TRELLO, "list_id": "../lists"}, {**TRELLO, "credentials": {"api_key": "k" * 32, "token": 'T"' * 20}},
                    {**TRELLO, "kind": "asana"}, {**TRELLO, "name": "bad\x00name"}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                create_task_tool(project=self.project, actor=self.owner, **bad)
        jira.list_id = "b" * 24
        with self.assertRaises(ValidationError):
            jira.save()
        # Another project's tool is not found, and disabling drops this tool's unstarted sends only.
        stranger = base.make_user("task-stranger@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other task org"),
                               user=stranger, name="Other task project", canonical_origin="https://other-task.example.com")
        theirs = create_task_tool(project=other, actor=stranger, **TRELLO)
        with self.assertRaises(PermissionDenied):
            disable_task_tool(project=self.project, actor=self.owner, task_tool_id=theirs.pk)
        waiting, kept = self.queued(trello), self.queued(SendToTaskTool.objects.get(pk=jira.pk))
        disabled = disable_task_tool(project=self.project, actor=self.owner, task_tool_id=trello.pk)
        self.assertEqual((disabled.state, disabled.revision), ("disabled", 2))
        waiting.refresh_from_db()
        kept.refresh_from_db()
        self.assertEqual((waiting.state, waiting.error_category, kept.state), ("failed", "destination_disabled", "queued"))
        self.assertEqual(SendToTaskTool.objects.get(pk=theirs.pk).state, "active")

    def test_task_tool_rows_have_one_destination_fail_closed_and_are_erased_with_their_organization(self):
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        tool = create_task_tool(project=self.project, actor=self.owner, **JIRA)
        webhook, _secret = create_webhook(project=self.project, actor=self.owner, name="Hook", url=base.HOOK)
        with self.assertRaises(ValidationError):
            self.queued(tool, webhook=webhook, webhook_revision=1)
        with self.assertRaises(ValidationError):
            self.queued(tool, item_key="SEO-1", item_url="https://team-one.atlassian.net/browse/SEO-1")
        with self.assertRaises(IntegrityError), transaction.atomic():
            SendToDelivery.objects.filter(pk=self.queued(tool).pk).update(item_key="SEO-1",
                                                                          item_url="https://x.example/SEO-1")
        row = self.queued(tool)
        authority = SendAuthority(self.project, self.owner)
        shown = delivery_payload(row, authority)
        self.assertEqual((shown["destination_type"], shown["host"], shown["webhook_id"], shown["can_resend"]),
                         ("jira_task", "team-one.atlassian.net", None, False))
        self.assertNotIn("jira-token", str(shown))
        with patch("jobs.send_to_delivery.post_webhook") as hook, patch("jobs.send_to_delivery.github_request") as github:
            self.assertFalse(execute_delivery(row.pk))
        hook.assert_not_called()
        github.assert_not_called()
        row.refresh_from_db()
        self.assertEqual((row.state, row.error_category), ("failed", "destination_unavailable"))
        self.assertFalse(SendAuthority(self.project, self.owner).can_send(row))
        waiting = self.queued(tool, destination=f"jira:{tool.pk}:closure",
                              delivery_key="c" * 64)
        with transaction.atomic():
            close_organization_deliveries(self.organization)
        waiting.refresh_from_db()
        self.assertEqual((SendToTaskTool.objects.get(pk=tool.pk).state, waiting.state, waiting.error_category),
                         ("disabled", "failed", "organization_closed"))
        stranger = base.make_user("task-erasure@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other erasure task org"),
                               user=stranger, name="Other", canonical_origin="https://other-erasure-task.example.com")
        theirs = create_task_tool(project=other, actor=stranger, **TRELLO)
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(SendToDelivery.objects.filter(project_id=self.project.pk).exists())
        self.assertFalse(SendToTaskTool.objects.filter(project_id=self.project.pk).exists())
        self.assertTrue(SendToTaskTool.objects.filter(pk=theirs.pk).exists())
