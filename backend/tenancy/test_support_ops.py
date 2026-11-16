from datetime import datetime, timedelta
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.core import mail
from django.core.exceptions import ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs import tests as fixtures
from . import support_requests as support
from .support_ops import (active_settings, add_business_hours, deliver, enqueue, enqueue_overdue, public_payload,
    publish_settings)
from .support_ops_models import DRAFT_LABEL, SupportNotification, SupportOperationSettings, draft_hours, draft_targets

IST = ZoneInfo("Europe/Istanbul")


@override_settings(DEBUG=True, STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}),
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend")
class SupportOperationTests(TransactionTestCase):
    setUp = fixtures.JobFoundationTests.setUp

    def submit(self, key="support-ops-001", category="job"):
        with patch("tenancy.support_ops._dispatch"):
            return support.create_support_request(project=self.project, actor=self.owner, command={"request_key": key,
                "category": category, "question": "Why did my job stop?", "job_id": None, "no_sensitive_data": True})

    def settings_row(self, **changes):
        return SupportOperationSettings.objects.create(**{**dict(version=1, created_by=self.owner,
            timezone_name="Europe/Istanbul", weekly_hours=draft_hours(), response_target_hours=draft_targets(),
            channels=["in_app"], languages=["en", "tr"], staff_notification_email="support@example.com",
            effective_at=timezone.now() - timedelta(minutes=1), confirmation_reference="support-2026-10"), **changes})

    def test_draft_schedule_is_labelled_until_published(self):
        payload = public_payload()
        self.assertEqual((payload["state"], payload["label"]), ("pending_confirmation", DRAFT_LABEL))
        self.assertEqual(payload["basis"], "targets_are_goals_not_guaranteed_response_times")
        with self.assertRaises(ValidationError):
            publish_settings(settings_id=self.settings_row(confirmation_reference="").pk, actor=self.owner)
        row = publish_settings(settings_id=self.settings_row(version=2).pk, actor=self.owner)
        self.assertEqual(active_settings(), row)
        self.assertEqual(public_payload()["state"], "published")
        self.assertEqual(Client().get("/api/public/support-operations/").json()["version"], 2)

    def test_business_hours_skip_nights_and_weekends(self):
        weekly = draft_hours()
        friday_afternoon = datetime(2026, 10, 23, 15, 0, tzinfo=IST)  # Friday
        self.assertEqual(add_business_hours(friday_afternoon, 4, zone="Europe/Istanbul", weekly=weekly),
            datetime(2026, 10, 26, 11, 0, tzinfo=IST))  # 2h Friday + 2h Monday
        saturday = datetime(2026, 10, 24, 12, 0, tzinfo=IST)
        self.assertEqual(add_business_hours(saturday, 1, zone="Europe/Istanbul", weekly=weekly),
            datetime(2026, 10, 26, 10, 0, tzinfo=IST))
        with self.assertRaises(ValidationError):
            add_business_hours(saturday, 10000, zone="Europe/Istanbul", weekly=weekly)

    def test_settings_validation(self):
        for bad in ({"weekly_hours": {**draft_hours(), "mon": [["18:00", "09:00"]]}},
                    {"weekly_hours": {day: [] for day in draft_hours()}},
                    {"response_target_hours": {**draft_targets(), "job": 0}},
                    {"timezone_name": "Mars/Base"}, {"channels": ["sms"]}):
            with self.subTest(bad=list(bad)), self.assertRaises(ValidationError):
                self.settings_row(version=SupportOperationSettings.objects.count() + 10, **bad)

    def test_new_request_notification_is_queued_once_and_skipped_without_a_recipient(self):
        self.submit()
        notification = SupportNotification.objects.get(kind="staff_new")
        self.assertEqual((notification.kind, notification.state), ("staff_new", "queued"))
        self.assertIsNone(enqueue(request_id=notification.request_id, kind="staff_new"))
        with override_settings(EMAIL_DELIVERY_ENABLED=True):
            self.assertEqual(deliver(notification.pk), "skipped")  # no published staff address
        notification.refresh_from_db()
        self.assertEqual(notification.error_category, "no_eligible_recipient")
        self.assertEqual(deliver(notification.pk), "skipped")  # already settled, never resent

    def test_staff_notification_carries_metadata_only(self):
        publish_settings(settings_id=self.settings_row().pk, actor=self.owner)
        self.submit()
        notification = SupportNotification.objects.get(kind="staff_new")
        with override_settings(EMAIL_DELIVERY_ENABLED=True):
            self.assertEqual(deliver(notification.pk), "sent")
        self.assertEqual(mail.outbox[-1].to, ["support@example.com"])
        self.assertNotIn("Why did my job stop?", mail.outbox[-1].body)

    def test_overdue_scan_enqueues_once_and_marks_stale_sending_unknown(self):
        self.submit()
        from .models import SupportRequest
        SupportRequest.objects.update(created_at=timezone.now() - timedelta(days=30))
        with patch("tenancy.support_ops._dispatch"):
            self.assertEqual(enqueue_overdue(), 1)
            self.assertEqual(enqueue_overdue(), 0)
        SupportNotification.objects.filter(kind="staff_overdue").update(state="sending",
            attempted_at=timezone.now() - timedelta(minutes=10))
        with patch("tenancy.support_ops._dispatch"):
            enqueue_overdue()
        self.assertEqual(SupportNotification.objects.get(kind="staff_overdue").state, "unknown")
