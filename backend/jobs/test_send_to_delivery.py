from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import ActionReview, Finding, JobRun, JobStatus, Opportunity, SendToDelivery, SendToWebhook
from .crawling import FetchDenied
from .send_to import canonical_body, verify
from .send_to_delivery import (SendAuthority, close_organization_deliveries, create_webhook, delivery_payload,
                               disable_webhook,
                               execute_delivery, preview, queue_delivery, recover_deliveries, webhook_payload)
from .send_to_transport import SendToError, outcome, post_webhook

HOOK = "https://hooks.example.com/services/T000/B000/tokenpart"


def make_user(email):
    user = get_user_model().objects.create_user(email, password="test-password")
    EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
    return user


class FakeConnection:
    sock = None

    def __init__(self, status):
        self.status, self.requests = status, []

    def connect(self):
        pass

    def request(self, method, target, body, headers):
        self.requests.append((method, target, body, headers))

    def getresponse(self):
        return SimpleNamespace(status=self.status, read=lambda limit: b"ignored")

    def close(self):
        pass


class SendToTransportTests(SimpleTestCase):
    def test_signed_post_after_before_send_and_status_outcomes(self):
        connection, order = FakeConnection(204), []
        with patch("jobs.send_to_transport._resolve_public_addresses", return_value=("93.184.216.34",)), \
                patch("jobs.send_to_transport._connection_factory", return_value=connection):
            result = post_webhook(HOOK, b'{"a":1}', secret="s" * 32, delivery_id=9, checkpoint=lambda: None,
                                  before_send=lambda: order.append(len(connection.requests)))
        self.assertEqual((result, order), (("sent", "2xx", ""), [0]))
        method, target, body, headers = connection.requests[0]
        self.assertEqual((method, target, body, headers["X-OrganicSEOOps-Delivery"]),
                         ("POST", "/services/T000/B000/tokenpart", b'{"a":1}', "9"))
        self.assertTrue(verify("s" * 32, int(headers["X-OrganicSEOOps-Timestamp"]), body,
                               headers["X-OrganicSEOOps-Signature"]))
        self.assertEqual([outcome(status)[0] for status in (200, 302, 404, 408, 429, 503)],
                         ["sent", "failed", "failed", "unknown", "unknown", "unknown"])
        with self.assertRaises(ValidationError):
            post_webhook("https://127.0.0.1/x", b"{}", secret="s" * 32, delivery_id=1, checkpoint=lambda: None,
                         before_send=lambda: None)
        # A refused address is a clean failure before any byte; a lost response after the request is uncertain.
        marks = []
        with patch("jobs.send_to_transport._resolve_public_addresses", side_effect=FetchDenied("private")), \
                self.assertRaises(SendToError) as denied:
            post_webhook(HOOK, b"{}", secret="s" * 32, delivery_id=1, checkpoint=lambda: None,
                         before_send=lambda: marks.append("sent"))
        self.assertEqual((denied.exception.sent, denied.exception.category, marks), (False, "egress_denied", []))
        broken = FakeConnection(200)
        broken.getresponse = lambda: (_ for _ in ()).throw(OSError("reset"))
        with patch("jobs.send_to_transport._resolve_public_addresses", return_value=("93.184.216.34",)), \
                patch("jobs.send_to_transport._connection_factory", return_value=broken), \
                self.assertRaises(SendToError) as lost:
            post_webhook(HOOK, b"{}", secret="s" * 32, delivery_id=1, checkpoint=lambda: None, before_send=lambda: None)
        self.assertEqual((lost.exception.sent, lost.exception.category), (True, "request_outcome_unknown"))


@override_settings(STORAGES=TEST_STORAGES, SEND_TO_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SendToDeliveryTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.send_to_delivery.dispatch")
        self.dispatch = dispatch.start()
        self.addCleanup(dispatch.stop)
        self.owner = make_user("send-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Send org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Send project",
                                      canonical_origin="https://send.example.com")
        self.finding, self.action = self.sources(self.project, self.owner)
        self.webhook, self.secret = create_webhook(project=self.project, actor=self.owner, name="Team hook", url=HOOK)

    def sources(self, project, actor):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor,
            handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED)
        finding, = Finding.objects.bulk_create([Finding(project=project, actor=actor, source_backlink=job,
            detector="technical_missing_title", method_version="v1", subject=project.canonical_origin + "/a",
            fingerprint="b" * 64, evidence={})])
        review = Opportunity.objects.create(project=project, finding=finding, actor=actor, priority="high",
                                            review_reason="Money page")
        action = ActionReview.objects.create(project=project, opportunity=review, actor=actor,
            request_key=f"action-key-{project.pk:04d}", state="accepted", action_kind="refresh",
            affected_urls=[project.canonical_origin + "/a"], acceptance_criteria="Unique title", reason="Missing title")
        return finding, action

    def approve(self, source_type="finding", source_id=None, **changes):
        source_id = source_id or (self.finding.pk if source_type == "finding" else self.action.pk)
        shown = preview(project=self.project, actor=self.owner, source_type=source_type, source_id=source_id)
        return queue_delivery(**{**dict(project=self.project, actor=self.owner, source_type=source_type,
            source_id=source_id, webhook_id=self.webhook.pk, message_sha256=shown["message_sha256"]), **changes})

    def send(self, result):
        calls = []

        def fake(url, body, *, secret, delivery_id, checkpoint, before_send):
            checkpoint()
            before_send()
            calls.append((url, body, secret, delivery_id))
            if isinstance(result, Exception):
                raise result
            return result

        return fake, calls

    def test_webhook_secret_is_shown_once_encrypted_and_only_managers_add_endpoints(self):
        self.assertNotIn(self.secret, self.webhook.encrypted_secret)
        self.assertTrue(self.webhook.encrypted_secret.startswith("v1:") and len(self.secret) >= 32)
        self.assertEqual(webhook_payload(self.webhook)["host"], "hooks.example.com")
        self.assertNotIn("tokenpart", str(webhook_payload(self.webhook)))
        viewer = make_user("send-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        with self.assertRaises(PermissionDenied):
            create_webhook(project=self.project, actor=viewer, name="Mine", url=HOOK)
        self.assertEqual(preview(project=self.project, actor=viewer, source_type="action",
                                 source_id=self.action.pk)["message"]["source"]["type"], "action")
        with self.assertRaises(PermissionDenied):
            self.approve(actor=viewer)
        for bad in ("http://hooks.example.com/x", "https://localhost/x", "https://hooks.example.com/x?t=1"):
            with self.assertRaises(ValidationError):
                create_webhook(project=self.project, actor=self.owner, name="Bad", url=bad)
        with override_settings(SEND_TO_ENCRYPTION_KEYS=()), self.assertRaises(ValidationError):
            create_webhook(project=self.project, actor=self.owner, name="No keys", url=HOOK)
        self.assertEqual(SendToWebhook.objects.count(), 1)

    def test_duplicate_approval_is_one_delivery_and_other_projects_are_refused(self):
        first = self.approve()
        again = self.approve()
        self.assertEqual((first.pk, SendToDelivery.objects.count(), self.dispatch.call_count), (again.pk, 1, 1))
        self.assertNotIn("tokenpart", str(delivery_payload(first, SendAuthority(self.project, self.owner))))
        with self.assertRaises(ValidationError):
            self.approve(message_sha256="0" * 64)
        stranger = make_user("send-stranger@example.com")
        other_org = create_organization(user=stranger, name="Other send org")
        other = create_project(organization=other_org, user=stranger, name="Other send project",
                               canonical_origin="https://other-send.example.com")
        other_finding, _ = self.sources(other, stranger)
        foreign_hook, _ = create_webhook(project=other, actor=stranger, name="Theirs", url=HOOK)
        with self.assertRaises(PermissionDenied):  # another project's endpoint
            self.approve(webhook_id=foreign_hook.pk)
        with self.assertRaises(PermissionDenied):  # another project's finding
            preview(project=self.project, actor=self.owner, source_type="finding", source_id=other_finding.pk)
        with self.assertRaises(PermissionDenied):  # an outsider on this project
            queue_delivery(project=self.project, actor=stranger, source_type="finding", source_id=self.finding.pk,
                           webhook_id=self.webhook.pk, message_sha256=first.message_sha256)
        self.assertEqual(SendToDelivery.objects.filter(project=self.project).count(), 1)

    def test_send_signs_the_stored_bytes_once_and_records_only_the_status_class(self):
        delivery = self.approve(source_type="action")
        fake, calls = self.send(("sent", "2xx", ""))
        with patch("jobs.send_to_delivery.post_webhook", side_effect=fake):
            self.assertTrue(execute_delivery(delivery.pk))
            self.assertFalse(execute_delivery(delivery.pk))  # redelivered task: nothing is sent twice
        delivery.refresh_from_db()
        self.assertEqual((delivery.state, delivery.status_class, len(calls)), ("sent", "2xx", 1))
        self.assertEqual(calls[0][:3], (HOOK, canonical_body(delivery.message), self.secret))
        with self.assertRaises(ValidationError):
            delivery.message = {**delivery.message, "title": "changed"}
            delivery.save()

    def test_uncertain_outcome_is_never_retried_and_a_person_can_resend_once(self):
        delivery = self.approve()
        fake, calls = self.send(SendToError("request_outcome_unknown", sent=True))
        with patch("jobs.send_to_delivery.post_webhook", side_effect=fake):
            self.assertFalse(execute_delivery(delivery.pk))
            self.assertFalse(execute_delivery(delivery.pk))
        delivery.refresh_from_db()
        self.assertEqual((delivery.state, len(calls)), ("unknown", 1))
        self.assertTrue(delivery_payload(delivery, SendAuthority(self.project, self.owner))["can_resend"])
        self.assertEqual(self.approve().pk, delivery.pk)  # the same approval does not send again
        resent = self.approve(resend_of=delivery.pk)
        self.assertEqual((resent.attempt, resent.retry_of, resent.state), (2, delivery.pk, "queued"))
        self.assertNotEqual(resent.delivery_key, delivery.delivery_key)
        self.assertEqual(self.approve(resend_of=delivery.pk).pk, resent.pk)
        fake, calls = self.send(("sent", "2xx", ""))
        with patch("jobs.send_to_delivery.post_webhook", side_effect=fake):
            execute_delivery(resent.pk)
        with self.assertRaises(ValidationError):  # a delivered message is never re-sent
            self.approve(resend_of=resent.pk)
        # Recovery never sends: stale sending becomes unknown and a stale approval is dropped.
        stuck = self.approve(source_type="action")
        SendToDelivery.objects.filter(pk=stuck.pk).update(state="sending", sent_at=timezone.now() - timedelta(minutes=10))
        late, old = (SendToDelivery.objects.create(project=self.project, webhook=self.webhook, webhook_revision=1,
            destination=f"webhook:old:{key}", delivery_key=key * 64, source_type="finding", source_id=self.finding.pk,
            message=delivery.message, message_sha256=delivery.message_sha256, actor=self.owner) for key in "cd")
        SendToDelivery.objects.filter(pk__in=[late.pk, old.pk]).update(created_at=timezone.now() - timedelta(minutes=10))
        with patch("jobs.send_to_delivery.post_webhook") as network:
            self.assertFalse(execute_delivery(late.pk))  # a late task redelivery refuses a stale approval itself
            self.assertEqual(recover_deliveries(), {"unknown": 1, "expired": 1})
        network.assert_not_called()
        self.assertEqual([(row.state, row.error_category) for row in SendToDelivery.objects.filter(
            pk__in=[late.pk, old.pk]).order_by("pk")], [("failed", "approval_expired")] * 2)

    def test_disabled_endpoint_drops_queued_and_deliveries_are_exported_and_erased_with_their_organization(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        queued = self.approve()
        disable_webhook(project=self.project, actor=self.owner, webhook_id=self.webhook.pk)
        with patch("jobs.send_to_delivery.post_webhook") as network:
            self.assertFalse(execute_delivery(queued.pk))
        network.assert_not_called()
        queued.refresh_from_db()
        self.assertEqual((queued.state, queued.error_category), ("failed", "endpoint_disabled"))
        with self.assertRaises(ValidationError):
            self.approve()
        live, _ = create_webhook(project=self.project, actor=self.owner, name="Second", url=HOOK)
        with transaction.atomic():
            close_organization_deliveries(self.organization)
        self.assertEqual(SendToWebhook.objects.get(pk=live.pk).state, "disabled")
        stranger = make_user("send-erasure@example.com")
        other_org = create_organization(user=stranger, name="Other erasure org")
        other = create_project(organization=other_org, user=stranger, name="Other erasure project",
                               canonical_origin="https://other-erasure.example.com")
        self.sources(other, stranger)
        theirs, _ = create_webhook(project=other, actor=stranger, name="Theirs", url=HOOK)
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.SendToDelivery", after_id=0, through_id=queued.pk)
        self.assertEqual([row["id"] for row in exported["rows"]], [queued.pk])
        self.assertNotIn("tokenpart", str(exported["rows"]))
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(SendToDelivery.objects.filter(project_id=self.project.pk).exists())
        self.assertFalse(SendToWebhook.objects.filter(project_id=self.project.pk).exists())
        self.assertTrue(SendToWebhook.objects.filter(pk=theirs.pk).exists())
