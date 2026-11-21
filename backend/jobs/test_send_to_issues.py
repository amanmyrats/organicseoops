"""C11.1c2: send a Finding or Action to GitHub Issues as one approved, exactly rendered issue, opened at most once."""
from datetime import timedelta
import json
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.cache import cache
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from integrations.repository_models import RepositoryApplication, RepositoryConsent, RepositoryGrant
from integrations.repository_oauth import seal
from integrations.repository_transport import RepositoryError, issue_payload_valid
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_send_to_delivery as base
from .models import SendToDelivery
from .send_to import ISSUE_SCHEMA, issue_message
from .send_to_delivery import (SendAuthority, close_organization_deliveries, create_webhook, delivery_payload,
                               execute_delivery, preview, queue_delivery)

REPO = "example-org/site"
TOKEN = "ghu_" + "t" * 20
RECEIPT = {"number": 12, "html_url": f"https://github.com/{REPO}/issues/12", "state": "open",
           "repository_url": f"https://api.github.com/repos/{REPO}"}


class IssueRenderingTests(SimpleTestCase):
    def test_title_cannot_mention_or_link_and_the_body_cannot_close_its_fence(self):
        message = {"schema": "organicseoops.send-to.v1", "source": {"type": "finding", "id": "5", "project_id": 1},
                   "title": "SEO finding: x on @octocat #12\nnext", "facts": {},
                   "body": "Ask @team about #3 and owner/repo#4\n```\nnot closed\n````` five"}
        rendered = issue_message(message)
        self.assertEqual(rendered, issue_message(message))  # deterministic, so its hash is what is approved
        self.assertEqual((rendered["schema"], rendered["source"]), (ISSUE_SCHEMA, message["source"]))
        self.assertEqual(rendered["title"], "SEO finding: x on ＠octocat ＃12 next")
        header, quoted = rendered["body"].split("\n\n", 1)
        self.assertNotIn("@", header + rendered["title"])
        self.assertNotIn("#", header + rendered["title"])
        self.assertEqual(quoted, "``````text\n" + message["body"] + "\n``````\n")  # one backtick longer than any run
        self.assertTrue(issue_payload_valid({"title": rendered["title"], "body": rendered["body"]}))
        plain = issue_message({**message, "title": "x" * 400, "body": "no fences"})
        self.assertEqual((len(plain["title"]) <= 256, plain["body"].split("\n\n", 1)[1]),
                         (True, "```text\nno fences\n```\n"))


@override_settings(STORAGES=TEST_STORAGES, SEND_TO_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
                   PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SendToIssueDeliveryTests(TransactionTestCase):
    def setUp(self):
        network = patch("socket.create_connection", side_effect=AssertionError("no real network in send-to tests"))
        network.start()
        self.addCleanup(network.stop)
        dispatch = patch("jobs.send_to_delivery.dispatch")
        self.dispatch = dispatch.start()
        self.addCleanup(dispatch.stop)
        self.owner = base.make_user("issue-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Issue org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Issue project",
                                      canonical_origin="https://issue.example.com")
        self.finding, self.action = base.SendToDeliveryTests.sources(None, self.project, self.owner)
        self.app = RepositoryApplication.objects.create(key="issues", app_id=5678, client_id="Iv1.issues0123456789",
            redirect_uri="https://app.example.com/api/integrations/repository/issues/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "i" * 40}))
        self.grant = self.connect(self.project, self.owner)

    def connect(self, project, actor, *, app=None, commit_sha=""):
        app = app or self.app
        consent = RepositoryConsent.objects.create(organization=project.organization, project=project, actor=actor,
            application=app, app_revision=app.revision, repository=REPO, repository_id=77, commit_sha=commit_sha,
            state_digest=f"{RepositoryConsent.objects.count() + 1:064x}", session_digest="0" * 64, status="consumed",
            used_at=timezone.now(), expires_at=timezone.now() + timedelta(minutes=10))
        return RepositoryGrant.objects.create(organization=project.organization, project=project, actor=actor,
            application=app, consent=consent, repository=REPO, repository_id=77, commit_sha=commit_sha,
            github_user_id=9, installation_id=300, state="active", revision=1,
            encrypted_tokens=seal(f"grant:{consent.pk}", {"access_token": TOKEN, "refresh_token": None}),
            expires_at=timezone.now() + timedelta(hours=8))

    def approve(self, source_type="finding", actor=None, **changes):
        source_id = self.finding.pk if source_type == "finding" else self.action.pk
        shown = preview(project=self.project, actor=self.owner, source_type=source_type, source_id=source_id,
                        github_grant_id=self.grant.pk)
        return queue_delivery(**{**dict(project=self.project, actor=actor or self.owner, source_type=source_type,
            source_id=source_id, github_grant_id=self.grant.pk, message_sha256=shown["message_sha256"]), **changes})

    def github(self, response=RECEIPT, *, error=None, sent=True):
        calls = []

        def fake(path, *, token, checkpoint, before_send, write):
            checkpoint()
            if sent:
                before_send()
            calls.append((path, token, write))
            if error is not None:
                raise error
            return response

        return patch("jobs.send_to_delivery.github_request", side_effect=fake), calls

    def test_only_the_grant_owner_queues_one_exact_issue_and_it_is_opened_once(self):
        shown = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                        github_grant_id=self.grant.pk)
        plain = preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk)
        self.assertEqual((shown["message"]["schema"], shown["issue"]["title"], shown["issue"]["body"]),
                         (ISSUE_SCHEMA, shown["message"]["title"], shown["message"]["body"]))
        self.assertNotEqual(shown["message_sha256"], plain["message_sha256"])
        viewer, admin = base.make_user("issue-viewer@example.com"), base.make_user("issue-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        OrganizationMembership.objects.create(organization=self.organization, user=admin, role=MembershipRole.ADMIN)
        self.assertEqual(preview(project=self.project, actor=viewer, source_type="finding", source_id=self.finding.pk,
                                 github_grant_id=self.grant.pk)["message_sha256"], shown["message_sha256"])
        with self.assertRaises(PermissionDenied):
            self.approve(actor=viewer)
        with self.assertRaisesMessage(ValidationError, "Only the person who connected"):
            self.approve(actor=admin)  # GitHub would show the grant's owner as the author
        with self.assertRaisesMessage(ValidationError, "preview it again"):
            self.approve(message_sha256=plain["message_sha256"])  # the webhook message is not the approved issue
        hook, _ = create_webhook(project=self.project, actor=self.owner, name="Hook", url=base.HOOK)
        for changes in ({"webhook_id": hook.pk}, {"github_grant_id": None}, {"github_grant_id": str(self.grant.pk)}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.approve(**changes)
        # Another project's issues grant and this project's code grant are not issue destinations.
        stranger = base.make_user("issue-stranger@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other issue org"), user=stranger,
                               name="Other issue project", canonical_origin="https://other-issue.example.com")
        primary = RepositoryApplication.objects.create(key="primary", app_id=1234, client_id="Iv1.0123456789abcdef",
            redirect_uri="https://app.example.com/api/integrations/repository/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "s" * 40}))
        for grant_id in (self.connect(other, stranger).pk, self.connect(self.project, self.owner, app=primary,
                                                                         commit_sha="a" * 40).pk):
            with self.subTest(grant=grant_id), self.assertRaises(PermissionDenied):
                preview(project=self.project, actor=self.owner, source_type="finding", source_id=self.finding.pk,
                        github_grant_id=grant_id)
            with self.subTest(grant=grant_id), self.assertRaises(PermissionDenied):
                self.approve(github_grant_id=grant_id)
        self.assertFalse(SendToDelivery.objects.exists())

        delivery = self.approve()
        self.assertEqual(self.approve().pk, delivery.pk)  # a double click is the same approval
        self.assertEqual((delivery.destination, delivery.github_grant_revision, delivery.webhook_id, self.dispatch.call_count),
                         (f"github:{self.grant.pk}", 1, None, 1))
        github, calls = self.github()
        with github:
            self.assertTrue(execute_delivery(delivery.pk))
            self.assertFalse(execute_delivery(delivery.pk))  # a redelivered task opens nothing twice
        self.assertEqual(calls, [(f"/repos/{REPO}/issues", TOKEN, {"operation": "create_issue", "payload": {
            "title": shown["issue"]["title"], "body": shown["issue"]["body"]}})])
        delivery.refresh_from_db()
        self.assertEqual((delivery.state, delivery.status_class, delivery.issue_number, delivery.issue_url),
                         ("sent", "2xx", 12, f"https://github.com/{REPO}/issues/12"))
        shown_row = delivery_payload(delivery, SendAuthority(self.project, self.owner))
        self.assertEqual((shown_row["destination_type"], shown_row["repository"], shown_row["issue_number"],
                          shown_row["webhook_id"], shown_row["can_resend"]), ("github_issue", REPO, 12, None, False))
        self.assertNotIn(TOKEN, str(shown_row))
        RepositoryGrant.objects.filter(pk=self.grant.pk).update(expires_at=timezone.now() - timedelta(minutes=1))
        with self.assertRaisesMessage(ValidationError, "Reconnect"):  # an expired token is never used
            self.approve("action")

    def test_after_the_request_only_clear_refusals_fail_and_nothing_is_retried(self):
        broken_receipt = {**RECEIPT, "html_url": "https://github.com/someone/else/issues/12"}
        cases = [(RepositoryError("egress_denied"), None, False, ("failed", "egress_denied")),
                 (RepositoryError("authorization_unavailable"), None, True, ("failed", "authorization_unavailable")),
                 (RepositoryError("quota_limited"), None, True, ("failed", "quota_limited")),
                 (RepositoryError("provider_unavailable"), None, True, ("unknown", "provider_unavailable")),
                 (RepositoryError("request_outcome_unknown"), None, True, ("unknown", "request_outcome_unknown")),
                 (None, broken_receipt, True, ("unknown", "issue_receipt_unavailable"))]
        delivery = None
        for attempt, (error, response, sent, expected) in enumerate(cases, start=1):
            delivery = self.approve(resend_of=delivery.pk if delivery else None)
            self.assertEqual((delivery.attempt, delivery.destination),
                             (attempt, f"github:{self.grant.pk}" + (f":attempt:{attempt}" if attempt > 1 else "")))
            github, calls = self.github(response or RECEIPT, error=error, sent=sent)
            with github:
                self.assertFalse(execute_delivery(delivery.pk))
                self.assertFalse(execute_delivery(delivery.pk))
            delivery.refresh_from_db()
            with self.subTest(expected=expected):
                self.assertEqual(((delivery.state, delivery.error_category), len(calls), delivery.issue_number),
                                 (expected, 1, None))
                self.assertEqual(delivery.sent_at is not None, sent)
                self.assertTrue(delivery_payload(delivery, SendAuthority(self.project, self.owner))["can_resend"])
        # A changed grant (here: disconnected) stops the queued approval before any request.
        queued = self.approve(resend_of=delivery.pk)
        RepositoryGrant.objects.filter(pk=self.grant.pk).update(state="revocation_pending", revision=2)
        github, calls = self.github()
        with github:
            self.assertFalse(execute_delivery(queued.pk))
        queued.refresh_from_db()
        self.assertEqual((queued.state, queued.error_category, calls), ("failed", "authority_or_destination_changed", []))
        # The grant can't open issues any more.
        self.assertFalse(delivery_payload(queued, SendAuthority(self.project, self.owner))["can_resend"])

    def test_closure_drops_queued_issues_and_rows_are_exported_and_erased_with_their_organization(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        queued = self.approve()
        with transaction.atomic():
            close_organization_deliveries(self.organization)
        queued.refresh_from_db()
        self.assertEqual((queued.state, queued.error_category), ("failed", "organization_closed"))
        github, calls = self.github()
        with github:
            self.assertFalse(execute_delivery(queued.pk))
        self.assertEqual(calls, [])
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.SendToDelivery", after_id=0, through_id=queued.pk)
        self.assertEqual([(row["id"], row["github_grant_id"]) for row in exported["rows"]], [(queued.pk, self.grant.pk)])
        self.assertNotIn(TOKEN, str(exported["rows"]))
        # Erasure needs the grant revoked first; the delivery (a PROTECT child) goes before the grant.
        RepositoryGrant.objects.filter(pk=self.grant.pk).update(state="revoked", encrypted_tokens="",
                                                                revoked_at=timezone.now())
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(SendToDelivery.objects.filter(project_id=self.project.pk).exists())
        self.assertFalse(RepositoryGrant.objects.filter(project_id=self.project.pk).exists())


@override_settings(STORAGES=TEST_STORAGES, SEND_TO_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
                   PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class SendToIssueApiTests(TransactionTestCase):
    """C11.1c2b: the HTTP API over issue sends; the socket is patched, so any network call fails the test."""
    connect = SendToIssueDeliveryTests.connect

    def setUp(self):
        cache.clear()  # the send_to write budget must not leak between tests or runs
        SendToIssueDeliveryTests.setUp(self)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/send-to/"

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def post(self, client, path, body):
        return client.post(self.base + path, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def member(self, email, role):
        user = base.make_user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return self.client_for(user)

    def test_only_the_grant_owner_sends_one_destination_and_resend_is_per_requester(self):
        owner = self.client_for(self.owner)
        admin = self.member("issue-api-admin@example.com", MembershipRole.ADMIN)
        viewer = self.member("issue-api-viewer@example.com", MembershipRole.VIEWER)
        grant_view = {"id": self.grant.pk, "repository": REPO, "repository_id": 77,
                      "expires_at": self.grant.expires_at.isoformat(), "source_current": True}
        expected = {owner: (True, True, True), admin: (True, False, False), viewer: (False, False, False)}
        for client, (can_manage, connected_by_you, can_send) in expected.items():
            overview = client.get(self.base).json()
            self.assertEqual((overview["can_manage"], overview["issues_configured"], overview["issue_grants"],
                              overview["issue_grants_has_more"]),
                             (can_manage, True, [{**grant_view, "connected_by_you": connected_by_you,
                                                  "can_send": can_send}], False))
            self.assertNotIn(TOKEN, json.dumps(overview))
        source = {"source_type": "finding", "source_id": self.finding.pk}
        shown = self.post(viewer, "preview/", {**source, "github_grant_id": self.grant.pk})
        self.assertEqual(shown.status_code, 200)
        self.assertEqual(shown.json()["issue"]["title"], shown.json()["message"]["title"])
        plain = self.post(viewer, "preview/", source).json()  # no destination: the webhook message, as before
        self.assertNotIn("issue", plain)
        hook, _ = create_webhook(project=self.project, actor=self.owner, name="Hook", url=base.HOOK)
        self.assertEqual(self.post(viewer, "preview/", {**source, "webhook_id": hook.pk}).json()["message_sha256"],
                         plain["message_sha256"])
        self.assertEqual([self.post(viewer, "preview/", {**source, **extra}).status_code for extra in (
            {"webhook_id": hook.pk, "github_grant_id": self.grant.pk}, {"github_grant_id": str(self.grant.pk)},
            {"webhook_id": hook.pk + 1000})], [400, 400, 404])
        send = {**source, "message_sha256": shown.json()["message_sha256"]}
        self.assertEqual([self.post(owner, "deliveries/", {**send, **extra}).status_code for extra in (
            {}, {"webhook_id": hook.pk, "github_grant_id": self.grant.pk}, {"webhook_id": hook.pk, "github_grant_id": None},
            {"github_grant_id": True})], [400, 400, 400, 400])
        issue = {**send, "github_grant_id": self.grant.pk}
        self.assertEqual(self.post(viewer, "deliveries/", issue).status_code, 403)
        refused = self.post(admin, "deliveries/", issue)  # GitHub would show the grant's owner as the author
        self.assertEqual(refused.status_code, 409)
        self.assertIn("Only the person who connected", refused.json()["errors"][0]["message"])
        self.assertFalse(SendToDelivery.objects.exists())

        first, again = self.post(owner, "deliveries/", issue), self.post(owner, "deliveries/", issue)
        self.assertEqual((first.status_code, again.status_code), (202, 202))
        row = first.json()["delivery"]
        self.assertEqual((row["id"], row["destination_type"], row["repository"], row["host"], row["state"],
                          row["can_resend"], self.dispatch.call_count),
                         (again.json()["delivery"]["id"], "github_issue", REPO, "github.com", "queued", False, 1))
        # A failed send can be re-sent only by the person who can send with that grant.
        SendToDelivery.objects.filter(pk=row["id"]).update(state="failed", error_category="quota_limited",
                                                           completed_at=timezone.now())
        self.assertEqual([client.get(self.base).json()["deliveries"][0]["can_resend"] for client in (owner, admin, viewer)],
                         [True, False, False])
        RepositoryGrant.objects.filter(pk=self.grant.pk).update(expires_at=timezone.now() - timedelta(minutes=1))
        overview = owner.get(self.base).json()
        self.assertEqual((overview["issue_grants"][0]["source_current"], overview["issue_grants"][0]["can_send"],
                          overview["deliveries"][0]["can_resend"]), (False, False, False))  # shown as "reconnect"
        expired = self.post(owner, "deliveries/", {**issue, "resend_of": row["id"]})
        self.assertEqual(expired.status_code, 409)
        self.assertIn("Reconnect", expired.json()["errors"][0]["message"])
        self.assertEqual(SendToDelivery.objects.count(), 1)

    def test_other_projects_issue_grants_and_code_grants_are_not_found(self):
        stranger = base.make_user("issue-api-stranger@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other issue API org"),
                               user=stranger, name="Other issue API project",
                               canonical_origin="https://other-issue-api.example.com")
        primary = RepositoryApplication.objects.create(key="primary", app_id=1234, client_id="Iv1.0123456789abcdef",
            redirect_uri="https://app.example.com/api/integrations/repository/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "s" * 40}))
        theirs = self.connect(other, stranger)
        code = self.connect(self.project, self.owner, app=primary, commit_sha="a" * 40)
        owner = self.client_for(self.owner)
        self.assertEqual([row["id"] for row in owner.get(self.base).json()["issue_grants"]], [self.grant.pk])
        source = {"source_type": "finding", "source_id": self.finding.pk}
        digest = self.post(owner, "preview/", {**source, "github_grant_id": self.grant.pk}).json()["message_sha256"]
        for grant in (theirs, code):
            with self.subTest(grant=grant.application.key):
                self.assertEqual(self.post(owner, "preview/", {**source, "github_grant_id": grant.pk}).status_code, 404)
                self.assertEqual(self.post(owner, "deliveries/", {**source, "github_grant_id": grant.pk,
                                                                  "message_sha256": digest}).status_code, 404)
        self.assertFalse(SendToDelivery.objects.exists())
