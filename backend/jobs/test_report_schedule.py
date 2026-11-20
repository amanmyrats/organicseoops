from datetime import datetime, timedelta, timezone as utc
from unittest.mock import patch

from django.core import mail
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_report_delivery as delivery_fixtures  # a module import, so its test classes do not run twice
from .models import (ProjectReportDocument, ProjectReportEmailDelivery, ProjectReportPendingDelivery,
                     ProjectReportSchedule, ProjectReportScheduleRun)
from .report_delivery import execute_delivery, preview
from .report_documents import create_report_document
from .report_schedule import (CANDIDATES, _occurrence, approve_pending, close_organization_report_schedules,
                              create_schedule, dismiss_pending, scan_report_schedules, set_schedule_enabled, step)
from .report_widgets import WIDGETS, source_id_of
from .test_report_delivery import ENABLED
from .usage import UsageLimitError


class ReportScheduleCadenceTests(SimpleTestCase):
    def test_cadence_steps_and_every_widget_kind_has_a_newest_source_rule(self):
        self.assertEqual(set(CANDIDATES), set(WIDGETS))
        start = datetime(2026, 1, 31, 9, 30, tzinfo=utc.utc)
        self.assertEqual(step(start, "weekly"), datetime(2026, 2, 7, 9, 30, tzinfo=utc.utc))
        self.assertEqual(step(start, "monthly"), datetime(2026, 2, 28, 9, 30, tzinfo=utc.utc))
        self.assertEqual(step(datetime(2026, 12, 15, tzinfo=utc.utc), "monthly"), datetime(2027, 1, 15, tzinfo=utc.utc))


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportScheduleTests(TransactionTestCase):
    setUp = delivery_fixtures.ReportEmailDeliveryTests.setUp
    setUp_documents = delivery_fixtures.ReportEmailDeliveryTests.setUp_documents
    user = delivery_fixtures.ReportEmailDeliveryTests.user
    health_snapshot = delivery_fixtures.ReportEmailDeliveryTests.health_snapshot
    member = delivery_fixtures.ReportEmailDeliveryTests.member

    def schedule(self, actor=None, key="schedule-0001", **changes):
        values = {"project": self.project, "actor": actor or self.owner, "request_key": key,
                  "template": "site_health_overview", "widget_kinds": ["site_health"], "title": "Weekly health",
                  "language": "en", "recipients": ["Reader@Example.invalid", "boss@example.invalid"],
                  "cadence": "weekly", "acknowledge_external_delivery": True}
        values.update(changes)
        return create_schedule(**values)

    def approve(self, pending, actor=None, **changes):
        shown = preview(project=self.project, actor=actor or self.owner, document_id=pending.document_id,
                        recipient=pending.recipient, language=pending.language)
        values = {"project": self.project, "actor": actor or self.owner, "pending_id": pending.pk,
                  "message_sha256": shown["message_sha256"], "acknowledge_external_delivery": True}
        values.update(changes)
        return approve_pending(**values), shown

    def test_a_due_scan_makes_one_document_and_pending_rows_and_never_sends_until_a_person_approves(self):
        viewer = self.member("schedule-viewer@example.com", MembershipRole.VIEWER)
        schedule = self.schedule()
        self.assertEqual((schedule.recipients, schedule.enabled), (["reader@example.invalid", "boss@example.invalid"], True))
        self.assertEqual(self.schedule().pk, schedule.pk)  # replay by request key
        with self.assertRaisesMessage(ValidationError, "different schedule"):
            self.schedule(title="Another title")
        with self.assertRaises(PermissionDenied):
            self.schedule(actor=viewer, key="schedule-viewer")
        for bad in ({"recipients": ["a@example.invalid", "A@example.invalid"]}, {"recipients": []},
                    {"recipients": [f"r{n}@example.invalid" for n in range(11)]}, {"recipients": ["nope"]},
                    {"cadence": "daily"}, {"language": "de"}, {"acknowledge_external_delivery": False},
                    {"widget_kinds": ["rank_overview"]}, {"widget_kinds": "site_health"}, {"title": " padded "},
                    {"key": "bad key"}):
            with self.assertRaises(ValidationError, msg=bad):
                self.schedule(**{"key": "schedule-bad01", **bad})
        newer = self.health_snapshot(self.project, "https://documents.example.com", self.owner)
        # A member can create documents under any key; one under a guessable slot key does not block the occurrence.
        create_report_document(project=self.project, actor=viewer, template="site_health_overview",
            title="Weekly health", request_key=f"schedule-{schedule.pk}-{int(schedule.next_run_at.timestamp())}",
            sources=[{"kind": "site_health", "source_id": newer.pk}])
        with patch("jobs.report_schedule.is_email_suppressed", return_value=True):
            with self.assertRaisesMessage(ValidationError, "cannot receive email"):
                self.schedule(key="schedule-supp1")
        documents_before = ProjectReportDocument.objects.count()
        with override_settings(REPORT_EMAIL_DELIVERY_ENABLED=False):  # off until configured: nothing is made
            self.assertEqual(scan_report_schedules()["state"], "disabled")
        self.assertFalse(ProjectReportScheduleRun.objects.exists())
        now = timezone.now()
        self.assertEqual(scan_report_schedules(now=now), {"state": "scanned", "created": 1, "skipped": 0, "disabled": 0})
        run = ProjectReportScheduleRun.objects.get()
        document = run.document
        self.assertEqual(ProjectReportDocument.objects.count(), documents_before + 1)
        self.assertEqual((document.created_by_id, document.title, document.template, source_id_of(document.widgets[0])),
                         (self.owner.pk, "Weekly health", "site_health_overview", newer.pk))  # the newest source
        pending = list(ProjectReportPendingDelivery.objects.order_by("pk"))
        self.assertEqual([(row.recipient, row.state, row.document_id, row.language) for row in pending],
                         [("reader@example.invalid", "pending", document.pk, "en"),
                          ("boss@example.invalid", "pending", document.pk, "en")])
        # Nothing is approved, queued or sent by the schedule.
        self.assertFalse(ProjectReportEmailDelivery.objects.exists())
        self.assertEqual(len(mail.outbox), 0)
        self.dispatch.assert_not_called()
        schedule.refresh_from_db()
        self.assertEqual((schedule.next_run_at, schedule.last_run_at, schedule.last_error_category),
                         (step(run.scheduled_for, "weekly"), run.scheduled_for, ""))
        # A rescan, or the same occurrence again, makes nothing new.
        self.assertEqual(scan_report_schedules(now=now)["created"], 0)
        self.assertEqual(_occurrence(schedule, run.scheduled_for).pk, run.pk)
        self.assertEqual((ProjectReportScheduleRun.objects.count(), ProjectReportPendingDelivery.objects.count()), (1, 2))
        # Only a current owner/admin approves, with the digest of a fresh preview.
        with self.assertRaises(PermissionDenied):
            approve_pending(project=self.project, actor=viewer, pending_id=pending[0].pk, message_sha256="0" * 64,
                            acknowledge_external_delivery=True)
        stranger = self.user("schedule-stranger@example.com")
        foreign = create_project(organization=create_organization(user=stranger, name="Schedule stranger org"),
            user=stranger, name="Schedule stranger project", canonical_origin="https://schedule-stranger.example.com")
        with self.assertRaises(PermissionDenied):  # another project's pending row: never says which
            approve_pending(project=foreign, actor=stranger, pending_id=pending[0].pk, message_sha256="0" * 64,
                            acknowledge_external_delivery=True)
        with self.assertRaisesMessage(ValidationError, "preview it again"):
            self.approve(pending[0], message_sha256="0" * 64)
        with self.assertRaises(ValidationError):
            self.approve(pending[0], acknowledge_external_delivery=False)
        self.assertEqual(ProjectReportPendingDelivery.objects.get(pk=pending[0].pk).state, "pending")
        delivery, shown = self.approve(pending[0])
        self.assertEqual((delivery.document_id, delivery.recipient, delivery.body, delivery.actor_id, delivery.state),
                         (document.pk, "reader@example.invalid", shown["body"], self.owner.pk, "queued"))
        self.assertEqual(self.approve(pending[0])[0].pk, delivery.pk)  # a double click
        approved = ProjectReportPendingDelivery.objects.get(pk=pending[0].pk)
        self.assertEqual((approved.state, approved.delivery_id, approved.decided_by_id), ("approved", delivery.pk, self.owner.pk))
        with self.assertRaisesMessage(ValidationError, "already decided"):
            dismiss_pending(project=self.project, actor=self.owner, pending_id=pending[0].pk)
        self.dispatch.assert_called_once_with(delivery.pk)
        self.assertTrue(execute_delivery(delivery.pk))
        self.assertEqual([message.to for message in mail.outbox], [["reader@example.invalid"]])
        self.assertEqual(dismiss_pending(project=self.project, actor=self.owner, pending_id=pending[1].pk).state, "dismissed")
        self.assertEqual(dismiss_pending(project=self.project, actor=self.owner, pending_id=pending[1].pk).state, "dismissed")
        with self.assertRaises(ValidationError):  # the decision only moves forward
            row = ProjectReportPendingDelivery.objects.get(pk=pending[1].pk)
            row.state = "pending"
            row.save()
        # A later occurrence drops what was still pending from the one before; decided rows stay as they are.
        second = now + timedelta(days=7, hours=1)
        self.assertEqual(scan_report_schedules(now=second)["created"], 1)
        self.assertEqual(scan_report_schedules(now=second + timedelta(days=7))["created"], 1)
        runs = list(ProjectReportScheduleRun.objects.filter(schedule=schedule).order_by("pk"))
        self.assertEqual(len(runs), 3)
        self.assertEqual(set(ProjectReportPendingDelivery.objects.filter(run=runs[1]).values_list("state", "error_category")),
                         {("dropped", "superseded")})
        self.assertEqual(ProjectReportPendingDelivery.objects.filter(run=runs[2], state="pending").count(), 2)
        self.assertEqual([ProjectReportPendingDelivery.objects.get(pk=row.pk).state for row in pending],
                         ["approved", "dismissed"])
        self.assertEqual((ProjectReportEmailDelivery.objects.count(), len(mail.outbox)), (1, 1))

    def test_missing_sources_lost_authority_billing_and_closure_stop_or_skip_without_a_document(self):
        missing = self.schedule(key="schedule-miss1", template="custom", widget_kinds=["site_health", "rank_overview"])
        documents = ProjectReportDocument.objects.count()
        self.assertEqual(scan_report_schedules()["skipped"], 1)
        run = ProjectReportScheduleRun.objects.get(schedule=missing)
        self.assertEqual((run.state, run.error_category, run.document_id), ("skipped", "source_missing", None))
        self.assertEqual(ProjectReportDocument.objects.count(), documents)
        self.assertFalse(ProjectReportPendingDelivery.objects.exists())
        missing.refresh_from_db()
        self.assertEqual((missing.enabled, missing.last_error_category), (True, "source_missing"))
        # Pause and resume from now (missed slots are not made up).
        paused = set_schedule_enabled(project=self.project, actor=self.owner, schedule_id=missing.pk, enabled=False)
        self.assertEqual((paused.enabled, paused.next_run_at, paused.last_error_category), (False, None, "paused"))
        resumed = set_schedule_enabled(project=self.project, actor=self.owner, schedule_id=missing.pk, enabled=True)
        self.assertTrue(resumed.enabled and resumed.next_run_at <= timezone.now())
        # A demoted creator's schedule is disabled at the next scan and cannot be re-enabled by someone else.
        admin = self.member("schedule-admin@example.com", MembershipRole.ADMIN)
        demoted = self.schedule(actor=admin, key="schedule-admin1")
        OrganizationMembership.objects.filter(user=admin).update(role=MembershipRole.MEMBER)
        with self.assertRaises(PermissionDenied):
            set_schedule_enabled(project=self.project, actor=admin, schedule_id=demoted.pk, enabled=False)
        billing = self.schedule(key="schedule-bill1")
        with patch("jobs.report_schedule.require_billable_access",
                   side_effect=UsageLimitError("Billing unavailable.", category="billing_unavailable")):
            status = scan_report_schedules()
        self.assertEqual(status["disabled"], 3)  # missing (resumed), demoted and billing: all lose billing or the creator
        demoted.refresh_from_db()
        self.assertEqual((demoted.enabled, demoted.next_run_at, demoted.last_error_category),
                         (False, None, "creator_authority_lost"))
        billing.refresh_from_db()
        self.assertEqual((billing.enabled, billing.last_error_category), (False, "billing_unavailable"))
        with self.assertRaisesMessage(ValidationError, "can no longer send"):
            set_schedule_enabled(project=self.project, actor=self.owner, schedule_id=demoted.pk, enabled=True)
        with self.assertRaises(PermissionDenied):  # another project's schedule id
            stranger = self.user("schedule-other@example.com")
            other = create_project(organization=create_organization(user=stranger, name="Schedule other org"),
                user=stranger, name="Schedule other project", canonical_origin="https://schedule-other.example.com")
            set_schedule_enabled(project=other, actor=stranger, schedule_id=billing.pk, enabled=True)
        # At most 5 active schedules per project.
        set_schedule_enabled(project=self.project, actor=self.owner, schedule_id=billing.pk, enabled=True)
        for number in range(4):
            self.schedule(key=f"schedule-cap0{number}")
        with self.assertRaisesMessage(ValidationError, "5 active"):
            self.schedule(key="schedule-cap09")
        # Closure stops every schedule for good and drops what waits for approval.
        with patch("jobs.report_schedule.is_email_suppressed", side_effect=lambda address: address.startswith("boss@")):
            self.assertEqual(scan_report_schedules()["created"], 5)  # a suppressed address is dropped, never pending
        self.assertEqual(sorted(ProjectReportPendingDelivery.objects.values_list("recipient", "state", "error_category")),
                         [("boss@example.invalid", "dropped", "address_suppressed")] * 5
                         + [("reader@example.invalid", "pending", "")] * 5)
        close_organization_report_schedules(self.organization)
        self.assertFalse(ProjectReportSchedule.objects.filter(enabled=True).exists())
        self.assertEqual(set(ProjectReportSchedule.objects.values_list("last_error_category", flat=True))
                         - {"creator_authority_lost", "billing_unavailable", "source_missing"}, {"organization_closed"})
        self.assertEqual(set(ProjectReportPendingDelivery.objects.values_list("state", "error_category")),
                         {("dropped", "organization_closed"), ("dropped", "address_suppressed")})
        self.assertEqual(scan_report_schedules()["created"], 0)
        self.assertFalse(ProjectReportEmailDelivery.objects.exists())
        self.assertEqual(len(mail.outbox), 0)

    def test_schedules_are_exported_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        mine = self.schedule()
        scan_report_schedules()
        pending = ProjectReportPendingDelivery.objects.order_by("pk").first()
        delivery, _shown = self.approve(pending)
        self.assertTrue(execute_delivery(delivery.pk))  # a sent delivery does not hold back erasure
        stranger = self.user("schedule-erasure@example.com")
        other_project = create_project(organization=create_organization(user=stranger, name="Schedule erasure org"),
            user=stranger, name="Schedule erasure project", canonical_origin="https://schedule-erasure.example.com")
        theirs = create_schedule(project=other_project, actor=stranger, request_key="schedule-0003",
            template="site_health_overview", widget_kinds=["site_health"], title="Theirs", language="tr",
            recipients=["okur@example.invalid"], cadence="monthly", acknowledge_external_delivery=True)
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReportSchedule", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        self.assertEqual(exported["rows"][0]["recipients"], ["reader@example.invalid", "boss@example.invalid"])
        self.assertNotIn("request_key", exported["rows"][0])
        for label, model in (("jobs.ProjectReportScheduleRun", ProjectReportScheduleRun),
                             ("jobs.ProjectReportPendingDelivery", ProjectReportPendingDelivery)):
            rows = project_customer_rows(organization=self.organization, actor=self.owner, model_label=label,
                                         after_id=0, through_id=model.objects.order_by("-pk").first().pk)["rows"]
            self.assertEqual(sorted(row["id"] for row in rows), sorted(model.objects.values_list("pk", flat=True)))
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportSchedule.objects.filter(pk=mine.pk).exists())
        self.assertFalse(ProjectReportScheduleRun.objects.exists())
        self.assertFalse(ProjectReportPendingDelivery.objects.exists())
        self.assertFalse(ProjectReportEmailDelivery.objects.exists())
        self.assertTrue(ProjectReportSchedule.objects.filter(pk=theirs.pk).exists())
