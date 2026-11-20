from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from django.core import mail
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import AuditEvent, AuditEventType, MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_report_documents as document_fixtures
from .models import ProjectReportDocument, ProjectReportEmailDelivery
from .report_delivery import (close_organization_report_emails, execute_delivery, preview, queue_delivery,
                              recover_email_deliveries, render_message)
from .report_documents import create_report_document

ENABLED = {"REPORT_EMAIL_DELIVERY_ENABLED": True, "EMAIL_DELIVERY_ENABLED": True,
           "DEFAULT_FROM_EMAIL": "reports@example.invalid"}


class ReportEmailRenderTests(SimpleTestCase):
    def document(self, **widget):
        base = {"kind": "search_console_summary", "as_of": "2026-11-01",
                "evidence_label": "search_console_stored_provider_totals_top_rows_only",
                "data": {"score": 80, "band": "good", "ratio": 0.5, "flag": True, "Bad Key": 9,
                         "top_queries": ["buy pills https://evil.example/x", "second"],
                         "note": "visit http://evil.example now", "areas": {"crawl": {"score": 5}, "deep": {"a": 1}},
                         "host": "evil.example"},
                "limitations": ["Stored provider totals only.", "See https://evil.example/more", "Fine."],
                "comparison": {"previous_as_of": "2026-10-01",
                               "evidence_label": "crawl_stored_facts_two_crawl_compare_not_ranking_proof",
                               "data": {"entered": 3, "left": 1, "name": "Evil Query"}}}
        base.update(widget)
        return SimpleNamespace(title="Q4 ‮report‬", branding={"display_name": "Acme Ltd"},
                               created_at=timezone.now(), widgets=[base])

    def test_text_is_deterministic_bounded_and_drops_untrusted_strings(self):
        document = self.document()
        subject, body = render_message(document, "en")
        self.assertEqual((subject, body), render_message(document, "en"))
        self.assertEqual(subject, "[OrganicSEOOps] Acme Ltd: Q4 report")
        for expected in ("== Search Console summary ==", "As of: 2026-11-01", "score: 80", "band: good", "ratio: 0.5",
                         "flag: yes", "top_queries: 2 items", "areas.crawl.score: 5","Compared with 2026-10-01:",
                         "entered: 3", "Stored provider totals only.", "Fine.",
                         "Evidence: stored Search Console totals and top rows only",
                         "  Evidence: two stored crawls compared; not proof of rankings"):
            self.assertIn(expected, body)
        for hostile in ("evil", "http", "buy pills", "Bad Key", "Evil Query", "‮"):
            self.assertNotIn(hostile, subject + body)
        turkish_subject, turkish = render_message(document, "tr")
        self.assertIn("== Search Console özeti ==", turkish)
        self.assertIn("Tarih: 2026-11-01", turkish)
        self.assertIn("kayıt", turkish)
        self.assertIn("Kanıt: yalnızca kayıtlı Search Console toplamları ve en üst satırlar", turkish)
        self.assertIn("  Kanıt: iki kayıtlı tarama karşılaştırıldı; sıralama kanıtı değildir", turkish)
        self.assertNotIn("evil", turkish_subject + turkish)
        # An unmapped label is shown only while it is code-shaped; anything else never reaches the body.
        future = "future_widget_" + "x" * 60
        self.assertIn(f"Evidence: {future}\n", render_message(self.document(evidence_label=future), "en")[1])
        for hostile in ("See https://evil.example/x", "Upper_Case_Label", "x" * 81, ["list"]):
            hostile_body = render_message(self.document(evidence_label=hostile, comparison=None), "en")[1]
            self.assertNotIn("Evidence", hostile_body)
            self.assertNotIn("evil", hostile_body)
        with self.assertRaises(ValidationError):
            render_message(document, "de")
        huge = self.document(limitations=["x" * 300] * 4)
        huge.widgets = huge.widgets * 12
        self.assertLessEqual(len(render_message(huge, "en")[1].encode()), 32768)


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportEmailDeliveryTests(TransactionTestCase):
    setUp_documents = document_fixtures.ReportDocumentTests.setUp
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot

    def setUp(self):
        self.setUp_documents()
        dispatch = patch("jobs.report_delivery.dispatch")
        self.dispatch = dispatch.start()
        self.addCleanup(dispatch.stop)
        self.document, _ = create_report_document(project=self.project, actor=self.owner, request_key="email-doc-0001",
            template="site_health_overview", title="Monthly health",
            sources=[{"kind": "site_health", "source_id": self.snapshot.pk}])

    def member(self, email, role):
        user = self.user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def approve(self, recipient="Reader@Example.invalid", **changes):
        shown = preview(project=self.project, actor=self.owner, document_id=self.document.pk, recipient=recipient,
                        language=changes.pop("language", "en"))
        values = {"project": self.project, "actor": self.owner, "document_id": self.document.pk,
                  "recipient": recipient, "language": shown["language"], "message_sha256": shown["message_sha256"],
                  "acknowledge_external_delivery": True}
        values.update(changes)
        return queue_delivery(**values)

    def test_approval_needs_owner_or_admin_an_acknowledgement_and_is_audited_once(self):
        viewer = self.member("email-viewer@example.com", MembershipRole.VIEWER)
        admin = self.member("email-admin@example.com", MembershipRole.ADMIN)
        stranger = self.user("email-stranger@example.com")
        foreign_project = create_project(organization=create_organization(user=stranger, name="Email stranger org"),
            user=stranger, name="Email stranger project", canonical_origin="https://email-stranger.example.com")
        foreign, _ = create_report_document(project=foreign_project, actor=stranger, request_key="email-doc-0002",
            template="site_health_overview", title="Theirs", sources=[{"kind": "site_health", "source_id":
                self.health_snapshot(foreign_project, "https://email-stranger.example.com", stranger).pk}])
        shown = preview(project=self.project, actor=admin, document_id=self.document.pk,
                        recipient="Reader@Example.invalid", language="en")
        self.assertEqual((shown["recipient"], shown["enabled"]), ("reader@example.invalid", True))
        self.assertIn("cannot be recalled", shown["disclosure"])
        for actor in (viewer, stranger):
            with self.assertRaises((PermissionDenied, ValidationError)):
                preview(project=self.project, actor=actor, document_id=self.document.pk,
                        recipient="reader@example.invalid", language="en")
        with self.assertRaises(PermissionDenied):  # another project's document: never says which
            preview(project=self.project, actor=self.owner, document_id=foreign.pk, recipient="r@example.invalid",
                    language="en")
        for bad in ({"acknowledge_external_delivery": False}, {"recipient": "not-an-address"},
                    {"message_sha256": "0" * 64}, {"document_id": 0}, {"resend_of": "1"}):
            with self.assertRaises(ValidationError, msg=bad):
                self.approve(**bad)
        with self.assertRaises(PermissionDenied):
            self.approve(actor=viewer)
        with override_settings(REPORT_EMAIL_DELIVERY_ENABLED=False), self.assertRaises(ValidationError):
            self.approve()
        with patch("jobs.report_delivery.is_email_suppressed", return_value=True), self.assertRaises(ValidationError):
            self.approve()
        self.assertEqual(ProjectReportEmailDelivery.objects.count(), 0)
        first = self.approve(actor=admin)
        self.assertEqual((first.state, first.recipient, first.attempt, first.document_id, first.actor_id),
                         ("queued", "reader@example.invalid", 1, self.document.pk, admin.pk))
        # The real site_health document's stored body carries its evidence caveat, a real date and its figures.
        self.assertIn("\nEvidence: stored crawl facts checked by fixed rules; not proof of rankings\n", first.body)
        self.assertRegex(first.body, r"\nAs of: \d{4}-\d{2}-\d{2}\n")
        self.assertRegex(first.body, r"\nFigures:\n  [a-z]")
        self.assertEqual(self.approve(actor=admin).pk, first.pk)  # a double click returns the same delivery
        events = AuditEvent.objects.filter(event_type=AuditEventType.REPORT_SHARE_CREATED, project=self.project)
        self.assertEqual(events.count(), 1)
        self.assertNotIn("reader@example", str(events.get().details))
        self.assertEqual(self.dispatch.call_count, 1)
        first.body = "Changed after approval"  # approved text and identity are immutable, outcomes only move forward
        with self.assertRaises(ValidationError):
            first.save()
        first.refresh_from_db()
        first.state = "sent"
        with self.assertRaises(ValidationError):
            first.save()
        with patch("jobs.report_delivery.DAILY_CAP", 1), self.assertRaises(ValidationError):
            self.approve(recipient="second@example.invalid")

    def test_send_once_uncertain_outcomes_resend_by_a_person_and_recheck_at_send(self):
        with self.settings(**ENABLED):
            sent = self.approve()
            self.assertTrue(execute_delivery(sent.pk))
            self.assertFalse(execute_delivery(sent.pk))  # a redelivered task sends nothing
            self.assertEqual([(m.to, m.subject) for m in mail.outbox], [(["reader@example.invalid"], sent.subject)])
            sent.refresh_from_db()
            self.assertEqual((sent.state, sent.error_category, sent.sent_at is not None), ("sent", "", True))
            self.assertEqual(mail.outbox[0].body, sent.body)
            # An uncertain result is never retried by the platform; a person re-sends it as attempt 2, once.
            lost = self.approve(recipient="lost@example.invalid")
            with patch("jobs.report_delivery.send_mail", side_effect=OSError("reset")) as attempted:
                self.assertFalse(execute_delivery(lost.pk))
            lost.refresh_from_db()
            self.assertEqual((lost.state, lost.error_category, attempted.call_count), ("unknown", "delivery_uncertain", 1))
            self.assertEqual(recover_email_deliveries(), {"unknown": 0, "expired": 0})
            with self.assertRaises(ValidationError):
                self.approve(recipient="lost@example.invalid", resend_of=sent.pk)  # sent rows are not re-sendable
            again = self.approve(recipient="lost@example.invalid", resend_of=lost.pk)
            self.assertEqual((again.attempt, again.retry_of, again.state), (2, lost.pk, "queued"))
            self.assertEqual(self.approve(recipient="lost@example.invalid", resend_of=lost.pk).pk, again.pk)
            self.assertTrue(execute_delivery(again.pk))
            self.assertEqual(len(mail.outbox), 2)
            # Every send-time condition is re-checked on the stored bytes.
            def queued(address):
                return self.approve(recipient=address)

            expired = queued("expired@example.invalid")
            ProjectReportEmailDelivery.objects.filter(pk=expired.pk).update(created_at=timezone.now() - timedelta(minutes=6))
            suppressed = queued("suppressed@example.invalid")
            with patch("jobs.report_delivery.is_email_suppressed", return_value=True):
                self.assertFalse(execute_delivery(suppressed.pk))
            off = queued("off@example.invalid")
            with override_settings(REPORT_EMAIL_DELIVERY_ENABLED=False):
                self.assertFalse(execute_delivery(off.pk))
            stale = queued("stale@example.invalid")
            tampered = queued("tampered@example.invalid")
            ProjectReportEmailDelivery.objects.filter(pk=tampered.pk).update(body="Changed after approval")
            self.assertFalse(execute_delivery(expired.pk))
            self.assertFalse(execute_delivery(tampered.pk))
            approver = self.member("email-demoted@example.com", MembershipRole.ADMIN)
            by_admin = self.approve(recipient="byadmin@example.invalid", actor=approver)
            OrganizationMembership.objects.filter(organization=self.organization, user=approver).update(
                role=MembershipRole.VIEWER)  # the approver lost the authority before the send
            self.assertFalse(execute_delivery(by_admin.pk))
            outcomes = {row.recipient: (row.state, row.error_category) for row in ProjectReportEmailDelivery.objects.filter(
                recipient__in=[e.split("@")[0] + "@example.invalid" for e in
                               ("expired", "suppressed", "off", "tampered", "byadmin")])}
            self.assertEqual(outcomes, {"expired@example.invalid": ("failed", "approval_expired"),
                "suppressed@example.invalid": ("failed", "address_suppressed"),
                "off@example.invalid": ("failed", "delivery_disabled"),
                "tampered@example.invalid": ("failed", "message_changed"),
                "byadmin@example.invalid": ("failed", "authority_changed")})
            self.assertEqual(len(mail.outbox), 2)
            self.assertEqual(ProjectReportEmailDelivery.objects.get(pk=stale.pk).state, "queued")
            # Recovery never sends: stale sending rows become unknown, stale approvals fail; closure drops the rest.
            ProjectReportEmailDelivery.objects.filter(pk=stale.pk).update(state="sending",
                sent_at=timezone.now() - timedelta(minutes=3))
            waiting = queued("waiting@example.invalid")
            ProjectReportEmailDelivery.objects.filter(pk=waiting.pk).update(created_at=timezone.now() - timedelta(minutes=9))
            fresh = queued("fresh@example.invalid")
            self.assertEqual(recover_email_deliveries(), {"unknown": 1, "expired": 1})
            close_organization_report_emails(self.organization)
            states = {row.recipient: (row.state, row.error_category)
                      for row in ProjectReportEmailDelivery.objects.filter(pk__in=[stale.pk, waiting.pk, fresh.pk])}
            self.assertEqual(states, {"stale@example.invalid": ("unknown", "worker_outcome_unknown"),
                "waiting@example.invalid": ("failed", "approval_expired"),
                "fresh@example.invalid": ("failed", "organization_closed")})
            self.assertEqual(len(mail.outbox), 2)

    def test_deliveries_are_exported_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        mine = self.approve()
        stranger = self.user("email-erasure@example.com")
        other_project = create_project(organization=create_organization(user=stranger, name="Email erasure org"),
            user=stranger, name="Email erasure project", canonical_origin="https://email-erasure.example.com")
        theirs_document, _ = create_report_document(project=other_project, actor=stranger,
            request_key="email-doc-0003", template="site_health_overview", title="Theirs", sources=[{
                "kind": "site_health", "source_id": self.health_snapshot(
                    other_project, "https://email-erasure.example.com", stranger).pk}])
        shown = preview(project=other_project, actor=stranger, document_id=theirs_document.pk,
                        recipient="reader@example.invalid", language="tr")
        theirs = queue_delivery(project=other_project, actor=stranger, document_id=theirs_document.pk,
            recipient="reader@example.invalid", language="tr", message_sha256=shown["message_sha256"],
            acknowledge_external_delivery=True)
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReportEmailDelivery", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertEqual((row["recipient"], row["document_id"], row["state"]), ("reader@example.invalid",
                                                                              self.document.pk, "queued"))
        # Queued approvals block erasure until they are settled; then the delivery goes before its document.
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        with self.assertRaises(ValidationError):
            delete_customer_database_records(run=run)
        close_organization_report_emails(self.organization)
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportEmailDelivery.objects.filter(pk=mine.pk).exists())
        self.assertFalse(ProjectReportDocument.objects.filter(pk=self.document.pk).exists())
        self.assertTrue(ProjectReportEmailDelivery.objects.filter(pk=theirs.pk).exists())
        self.assertTrue(ProjectReportDocument.objects.filter(pk=theirs_document.pk).exists())
