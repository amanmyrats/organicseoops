"""C11.2a: Jira/Trello task tools (sealed personal credentials, checked targets) and their delivery rows.

C11.2b: the Trello sender (transport against a fake connection, preview, queue, worker outcomes).
C11.2c: the Jira sender (the same, for one Jira Cloud issue).
"""
import base64
import json
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs.crawling import FetchDenied
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_send_to_delivery as base
from .models import SendToDelivery, SendToTaskTool
from .send_to import (JIRA_SCHEMA, TRELLO_SCHEMA, delivery_key, jira_document, jira_issue_message,
                      trello_card_message)
from .send_to_delivery import (SendAuthority, close_organization_deliveries, create_task_tool, create_webhook,
                               delivery_payload, disable_task_tool, execute_delivery, message_digest, preview,
                               queue_delivery, source_message, unseal_task_tool)
from .send_to_transport import SendToError, create_jira_issue, create_trello_card

JIRA = {"kind": "jira", "name": "SEO board", "site": "Team-One.atlassian.net", "project_key": "SEO",
        "issue_type_id": "10001", "credentials": {"email": "pm@example.com", "api_token": "jira-token-123456"}}
TRELLO = {"kind": "trello", "name": "Fix list", "list_id": "a" * 24,
          "credentials": {"api_key": "k" * 32, "token": "T" * 64}}
CARD = {"id": "5abbe4b7ddc1b351ef961414", "idList": "a" * 24, "idShort": 4, "shortLink": "H0TZyzbK",
        "shortUrl": "https://trello.com/c/H0TZyzbK", "url": "https://trello.com/c/H0TZyzbK/4-name-slug"}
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


class FakeTrello:
    """One HTTPS connection to the pinned Trello host: records the request and answers with a fixed status/body."""
    sock = None

    def __init__(self, status, body=b"", content_type="application/json; charset=utf-8"):
        self.status, self.body, self.content_type, self.requests = status, body, content_type, []

    def connect(self):
        pass

    def request(self, method, target, body, headers):
        self.requests.append((method, target, body, headers))

    def getresponse(self):
        chunks = [self.body, b""]
        return SimpleNamespace(status=self.status, read=lambda limit: chunks.pop(0),
                               getheaders=lambda: [("Content-Type", self.content_type),
                                                   ("Content-Length", str(len(self.body)))])

    def close(self):
        pass


class TrelloTransportTests(SimpleTestCase):
    def send(self, connection, *, resolve=("104.192.142.1",), **changes):
        marks = []
        arguments = {"credentials": TRELLO["credentials"], "list_id": "a" * 24, "name": "Card ＃1",
                     "desc": "note\n\n```\nbody\n```\n", "checkpoint": lambda: None,
                     "before_send": lambda: marks.append(len(connection.requests)), **changes}
        with patch("jobs.send_to_transport._resolve_public_addresses", return_value=resolve) as resolved, \
                patch("jobs.send_to_transport._connection_factory", return_value=connection) as factory:
            try:
                return create_trello_card(**arguments), marks
            finally:
                if resolved.called:
                    self.assertEqual(resolved.call_args.args[:2], ("api.trello.com", 443))
                    self.assertEqual(factory.call_args.args[:4], ("https", resolve[0], "api.trello.com", 443))

    def test_one_card_post_on_the_pinned_host_with_header_auth_and_a_receipt_bound_to_the_list(self):
        connection = FakeTrello(200, json.dumps(CARD).encode())
        receipt, marks = self.send(connection)
        self.assertEqual((receipt, marks), ({"key": CARD["id"], "url": CARD["shortUrl"]}, [0]))
        method, target, body, headers = connection.requests[0]
        self.assertEqual((method, target, headers["Host"], headers["Content-Type"]),
                         ("POST", "/1/cards", "api.trello.com", "application/json"))
        self.assertEqual(json.loads(body), {"idList": "a" * 24, "name": "Card ＃1", "desc": "note\n\n```\nbody\n```\n"})
        self.assertEqual(headers["Authorization"], f'OAuth oauth_consumer_key="{"k" * 32}", oauth_token="{"T" * 64}"')
        self.assertNotIn("T" * 64, target + body.decode())  # never in the query string or the body
        # Clear refusals and uncertain answers, each after the request left.
        for status, category in ((400, "request_refused"), (401, "authorization_unavailable"),
                                 (403, "authorization_unavailable"), (404, "destination_not_found"),
                                 (429, "quota_limited"), (409, "provider_outcome_unknown"),
                                 (449, "provider_outcome_unknown"), (503, "provider_outcome_unknown"),
                                 (201, "provider_outcome_unknown")):
            with self.subTest(status=status), self.assertRaises(SendToError) as failure:
                self.send(FakeTrello(status, b'{"error":"x"}'))
            self.assertEqual((failure.exception.category, failure.exception.sent), (category, True))
        # A 200 whose card is in another list, has no short link, or is not JSON gives no receipt.
        for body, content_type in ((json.dumps({**CARD, "idList": "b" * 24}).encode(), "application/json"),
                                   (json.dumps({**CARD, "shortUrl": "https://evil.example/c/H0TZyzbK"}).encode(),
                                    "application/json"),
                                   (b'{"id":"5abbe4b7ddc1b351ef961414","id":"x"}', "application/json"),
                                   (json.dumps(CARD).encode(), "text/html")):
            with self.subTest(body=body, content_type=content_type), self.assertRaises(SendToError) as failure:
                self.send(FakeTrello(200, body, content_type))
            self.assertEqual((failure.exception.category, failure.exception.sent), ("item_receipt_unavailable", True))
        # Bad input never connects; a refused address fails before any byte.
        for bad in ({"credentials": {"api_key": "k" * 32, "token": 'T"' * 20}}, {"list_id": "../x"}, {"name": ""}):
            unused = FakeTrello(200)
            with self.subTest(bad=bad), self.assertRaises(SendToError) as failure:
                self.send(unused, **bad)
            self.assertEqual((failure.exception.category, failure.exception.sent, unused.requests),
                             ("invalid_request", False, []))
        with patch("jobs.send_to_transport._resolve_public_addresses", side_effect=FetchDenied("private")), \
                self.assertRaises(SendToError) as denied:
            create_trello_card(credentials=TRELLO["credentials"], list_id="a" * 24, name="n", desc="d",
                               checkpoint=lambda: None, before_send=lambda: self.fail("must not send"))
        self.assertEqual((denied.exception.category, denied.exception.sent), ("egress_denied", False))


ISSUE = {"id": "10000", "key": "SEO-24", "self": "https://elsewhere.example/rest/api/3/issue/10000",
         "transition": {"status": 200, "errorCollection": {"errorMessages": [], "errors": {}}}}


class JiraTransportTests(SimpleTestCase):
    def send(self, connection, *, resolve=("104.192.142.1",), **changes):
        marks = []
        arguments = {"credentials": JIRA["credentials"], "site": "team-one.atlassian.net", "project_key": "SEO",
                     "issue_type_id": "10001", "message": jira_issue_message(MESSAGE), "checkpoint": lambda: None,
                     "before_send": lambda: marks.append(len(connection.requests)), **changes}
        with patch("jobs.send_to_transport._resolve_public_addresses", return_value=resolve) as resolved, \
                patch("jobs.send_to_transport._connection_factory", return_value=connection) as factory:
            try:
                return create_jira_issue(**arguments), marks
            finally:
                if resolved.called:
                    self.assertEqual(resolved.call_args.args[:2], (arguments["site"], 443))
                    self.assertEqual(factory.call_args.args[:4], ("https", resolve[0], arguments["site"], 443))

    def test_one_issue_post_on_the_tools_site_with_basic_auth_adf_and_a_receipt_bound_to_the_project(self):
        connection = FakeTrello(201, json.dumps(ISSUE).encode())
        receipt, marks = self.send(connection)
        # The link is built from our own site and the key, never from the answer's `self`.
        self.assertEqual((receipt, marks), ({"key": "SEO-24", "url": "https://team-one.atlassian.net/browse/SEO-24"}, [0]))
        method, target, body, headers = connection.requests[0]
        self.assertEqual((method, target, headers["Host"], headers["Content-Type"]),
                         ("POST", "/rest/api/3/issue", "team-one.atlassian.net", "application/json"))
        issue = jira_issue_message(MESSAGE)
        self.assertEqual(json.loads(body), {"fields": {"project": {"key": "SEO"}, "issuetype": {"id": "10001"},
                                                       "summary": issue["title"], "description": jira_document(issue)}})
        self.assertEqual(headers["Authorization"],
                         "Basic " + base64.b64encode(b"pm@example.com:jira-token-123456").decode())
        self.assertNotIn("jira-token", target + body.decode())
        # Documented refusals fail; anything else after the request (an undocumented 404, 409, 5xx, a 200) is unknown.
        for status, category in ((400, "request_refused"), (401, "authorization_unavailable"),
                                 (403, "authorization_unavailable"), (422, "request_refused"), (429, "quota_limited"),
                                 (404, "provider_outcome_unknown"), (409, "provider_outcome_unknown"),
                                 (503, "provider_outcome_unknown"), (200, "provider_outcome_unknown")):
            with self.subTest(status=status), self.assertRaises(SendToError) as failure:
                self.send(FakeTrello(status, b'{"errorMessages":["x"],"errors":{}}'))
            self.assertEqual((failure.exception.category, failure.exception.sent), (category, True))
        # A 201 for another project's key, a non-numeric id, a duplicate key or a non-JSON answer gives no receipt.
        for body, content_type in ((json.dumps({**ISSUE, "key": "OPS-24"}).encode(), "application/json"),
                                   (json.dumps({**ISSUE, "key": "SEO-24/../x"}).encode(), "application/json"),
                                   (json.dumps({**ISSUE, "id": 10000}).encode(), "application/json"),
                                   (b'{"id":"10000","key":"SEO-24","key":"SEO-25"}', "application/json"),
                                   (json.dumps(ISSUE).encode(), "text/html")):
            with self.subTest(body=body, content_type=content_type), self.assertRaises(SendToError) as failure:
                self.send(FakeTrello(201, body, content_type))
            self.assertEqual((failure.exception.category, failure.exception.sent), ("item_receipt_unavailable", True))
        # Bad input (another host, a Trello card, a colon in the email, a two-line summary) never connects.
        for bad in ({"site": "evil.example.com"}, {"site": "team.atlassian.net.evil.com"}, {"project_key": "seo"},
                    {"issue_type_id": "Bug"}, {"message": trello_card_message(MESSAGE)},
                    {"message": {**jira_issue_message(MESSAGE), "title": "a\nb"}},
                    {"credentials": {"email": "a:b@example.com", "api_token": "jira-token-123456"}},
                    {"credentials": TRELLO["credentials"]}):
            unused = FakeTrello(201)
            with self.subTest(bad=bad), self.assertRaises(SendToError) as failure:
                self.send(unused, **bad)
            self.assertEqual((failure.exception.category, failure.exception.sent, unused.requests),
                             ("invalid_request", False, []))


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
        # A kind without a sender (Jira is taken out of the set here) is dropped before any request.
        with patch("jobs.send_to_delivery.post_webhook") as hook, patch("jobs.send_to_delivery.github_request") as github, \
                patch("jobs.send_to_delivery.create_jira_issue") as jira_sender, \
                patch("jobs.send_to_delivery.SENDABLE_TASK_TOOLS", frozenset({"trello"})):
            self.assertFalse(execute_delivery(row.pk))
            self.assertFalse(SendAuthority(self.project, self.owner).can_send(row))
        hook.assert_not_called()
        github.assert_not_called()
        jira_sender.assert_not_called()
        row.refresh_from_db()
        self.assertEqual((row.state, row.error_category), ("failed", "destination_unavailable"))
        self.assertTrue(SendAuthority(self.project, self.owner).can_send(row))  # C11.2c: the creator may re-send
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

    def approve(self, tool, actor=None, **changes):
        shown = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                        task_tool_id=tool.pk)
        return queue_delivery(**{**dict(project=self.project, actor=actor or self.owner, source_type="finding",
            source_id=self.finding.pk, task_tool_id=tool.pk, message_sha256=shown["message_sha256"]), **changes})

    def trello(self, receipt=None, *, error=None, sent=True):
        calls = []

        def fake(*, credentials, list_id, name, desc, checkpoint, before_send):
            checkpoint()
            if sent:
                before_send()
            calls.append((credentials, list_id, name, desc))
            if error is not None:
                raise error
            return receipt or {"key": CARD["id"], "url": CARD["shortUrl"]}

        return patch("jobs.send_to_delivery.create_trello_card", side_effect=fake), calls

    def test_only_the_tool_creator_queues_one_exact_card_and_it_is_created_once(self):
        tool = create_task_tool(project=self.project, actor=self.owner, **TRELLO)
        shown = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                        task_tool_id=tool.pk)
        plain = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk)
        card = trello_card_message(plain["message"])
        self.assertEqual((shown["message"], shown["task"]),
                         (card, {"kind": "trello", "title": card["title"], "body": card["body"]}))
        self.assertNotEqual(shown["message_sha256"], plain["message_sha256"])
        viewer, admin = base.make_user("trello-viewer@example.com"), base.make_user("trello-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        OrganizationMembership.objects.create(organization=self.organization, user=admin, role=MembershipRole.ADMIN)
        with self.assertRaises(PermissionDenied):
            self.approve(tool, actor=viewer)
        with self.assertRaisesMessage(ValidationError, "Only the person who added this destination"):
            self.approve(tool, actor=admin)  # the card would be created with the owner's token
        with self.assertRaisesMessage(ValidationError, "preview it again"):
            self.approve(tool, message_sha256=plain["message_sha256"])
        hook, _ = create_webhook(project=self.project, actor=self.owner, name="Hook", url=base.HOOK)
        for changes in ({"webhook_id": hook.pk}, {"task_tool_id": str(tool.pk)}, {"task_tool_id": True}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.approve(tool, **changes)
        with self.assertRaises(ValidationError):
            preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                    task_tool_id=tool.pk, github_grant_id=1)
        # Another project's tool is not found; a Jira tool previews its own issue.
        stranger = base.make_user("trello-stranger@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other trello org"),
                               user=stranger, name="Other trello project", canonical_origin="https://other-trello.example.com")
        theirs = create_task_tool(project=other, actor=stranger, **TRELLO)
        with self.assertRaises(PermissionDenied):
            preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                    task_tool_id=theirs.pk)
        with self.assertRaises(PermissionDenied):
            self.approve(tool, task_tool_id=theirs.pk)
        jira = create_task_tool(project=self.project, actor=self.owner, **JIRA)
        self.assertEqual(preview(project=self.project, actor=self.owner, source_type="finding",
                                 source_id=self.finding.pk, task_tool_id=jira.pk)["task"]["kind"], "jira")
        self.assertFalse(SendToDelivery.objects.exists())

        delivery = self.approve(tool)
        self.assertEqual(self.approve(tool).pk, delivery.pk)  # a double click is the same approval
        self.assertEqual((delivery.destination, delivery.task_tool_revision, delivery.webhook_id),
                         (f"trello:{tool.pk}", 1, None))
        sender, calls = self.trello()
        with sender:
            self.assertTrue(execute_delivery(delivery.pk))
            self.assertFalse(execute_delivery(delivery.pk))  # a redelivered task creates nothing twice
        self.assertEqual(calls, [(TRELLO["credentials"], "a" * 24, shown["task"]["title"], shown["task"]["body"])])
        delivery.refresh_from_db()
        self.assertEqual((delivery.state, delivery.status_class, delivery.item_key, delivery.item_url),
                         ("sent", "2xx", CARD["id"], CARD["shortUrl"]))
        shown_row = delivery_payload(delivery, SendAuthority(self.project, self.owner))
        self.assertEqual((shown_row["destination_type"], shown_row["host"], shown_row["can_resend"]),
                         ("trello_task", "trello.com", False))
        self.assertNotIn("T" * 64, str(shown_row))
        disable_task_tool(project=self.project, actor=self.owner, task_tool_id=tool.pk)
        with self.assertRaisesMessage(ValidationError, "disabled"):
            self.approve(tool)

    def test_after_the_request_only_clear_trello_refusals_fail_and_nothing_is_retried(self):
        tool = create_task_tool(project=self.project, actor=self.owner, **TRELLO)
        cases = [(SendToError("egress_denied", sent=False), False, ("failed", "egress_denied")),
                 (SendToError("authorization_unavailable", sent=True, status_class="4xx"), True,
                  ("failed", "authorization_unavailable")),
                 (SendToError("destination_not_found", sent=True, status_class="4xx"), True,
                  ("failed", "destination_not_found")),
                 (SendToError("quota_limited", sent=True, status_class="4xx"), True, ("failed", "quota_limited")),
                 (SendToError("provider_outcome_unknown", sent=True, status_class="4xx"), True,
                  ("unknown", "provider_outcome_unknown")),
                 (SendToError("request_outcome_unknown", sent=True), True, ("unknown", "request_outcome_unknown")),
                 (SendToError("item_receipt_unavailable", sent=True, status_class="2xx"), True,
                  ("unknown", "item_receipt_unavailable"))]
        delivery = None
        for attempt, (error, sent, expected) in enumerate(cases, start=1):
            delivery = self.approve(tool, resend_of=delivery.pk if delivery else None)
            self.assertEqual((delivery.attempt, delivery.destination),
                             (attempt, f"trello:{tool.pk}" + (f":attempt:{attempt}" if attempt > 1 else "")))
            sender, calls = self.trello(error=error, sent=sent)
            with sender:
                self.assertFalse(execute_delivery(delivery.pk))
                self.assertFalse(execute_delivery(delivery.pk))
            delivery.refresh_from_db()
            with self.subTest(expected=expected):
                self.assertEqual(((delivery.state, delivery.error_category), len(calls), delivery.item_key),
                                 (expected, 1, ""))
                self.assertEqual(delivery.sent_at is not None, sent)
                self.assertTrue(delivery_payload(delivery, SendAuthority(self.project, self.owner))["can_resend"])
        # Only the creator may re-send; a disabled tool stops a queued approval before any request.
        admin = base.make_user("trello-resend-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=admin, role=MembershipRole.ADMIN)
        self.assertFalse(delivery_payload(delivery, SendAuthority(self.project, admin))["can_resend"])
        queued = self.approve(tool, resend_of=delivery.pk)
        SendToTaskTool.objects.filter(pk=tool.pk).update(state="disabled", disabled_at=timezone.now(), revision=2)
        sender, calls = self.trello()
        with sender:
            self.assertFalse(execute_delivery(queued.pk))
        queued.refresh_from_db()
        self.assertEqual((queued.state, queued.error_category, calls), ("failed", "authority_or_destination_changed", []))
        self.assertFalse(delivery_payload(queued, SendAuthority(self.project, self.owner))["can_resend"])

    def test_jira_issue_is_created_once_with_the_creators_token_and_only_clear_refusals_fail(self):
        tool = create_task_tool(project=self.project, actor=self.owner, **JIRA)
        admin = base.make_user("jira-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=admin, role=MembershipRole.ADMIN)
        with self.assertRaisesMessage(ValidationError, "Only the person who added this destination"):
            self.approve(tool, actor=admin)
        shown = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                        task_tool_id=tool.pk)
        calls = []

        def jira(outcome):
            def fake(*, credentials, site, project_key, issue_type_id, message, checkpoint, before_send):
                checkpoint()
                if not (isinstance(outcome, SendToError) and not outcome.sent):
                    before_send()
                calls.append((credentials, site, project_key, issue_type_id, message))
                if isinstance(outcome, SendToError):
                    raise outcome
                return outcome
            return patch("jobs.send_to_delivery.create_jira_issue", side_effect=fake)

        receipt = {"key": "SEO-24", "url": "https://team-one.atlassian.net/browse/SEO-24"}
        cases = [(SendToError("endpoint_unreachable", sent=False), ("failed", "endpoint_unreachable")),
                 (SendToError("request_refused", sent=True, status_class="4xx"), ("failed", "request_refused")),
                 (SendToError("provider_outcome_unknown", sent=True, status_class="4xx"),
                  ("unknown", "provider_outcome_unknown")),
                 (receipt, ("sent", ""))]
        delivery = None
        for attempt, (outcome, expected) in enumerate(cases, start=1):
            delivery = self.approve(tool, resend_of=delivery.pk if delivery else None)
            self.assertEqual(delivery.destination, f"jira:{tool.pk}" + (f":attempt:{attempt}" if attempt > 1 else ""))
            with jira(outcome):
                self.assertEqual(execute_delivery(delivery.pk), expected[0] == "sent")
                self.assertFalse(execute_delivery(delivery.pk))  # never sent or retried twice
            delivery.refresh_from_db()
            with self.subTest(expected=expected):
                self.assertEqual(((delivery.state, delivery.error_category), len(calls)), (expected, attempt))
        # The stored approved issue went out exactly, with the creator's credentials, to the tool's own target.
        self.assertEqual(calls[-1], (JIRA["credentials"], "team-one.atlassian.net", "SEO", "10001", shown["message"]))
        self.assertEqual((delivery.status_class, delivery.item_key, delivery.item_url),
                         ("2xx", receipt["key"], receipt["url"]))
        shown_row = delivery_payload(delivery, SendAuthority(self.project, self.owner))
        self.assertEqual((shown_row["destination_type"], shown_row["host"], shown_row["can_resend"]),
                         ("jira_task", "team-one.atlassian.net", False))
        self.assertNotIn("jira-token", str(shown_row))
