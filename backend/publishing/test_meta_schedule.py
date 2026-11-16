from datetime import timedelta
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs import test_content as content_fixtures
from .meta import seal
from .meta_models import MetaApplication, MetaConnection, MetaIntent, SocialSchedule
from .meta_schedule import execute_schedule, queue_schedule, recover_schedules
from .meta_transport import MetaError


class FakeGraph:
    def __init__(self, response=None, error=None):
        self.response = response if response is not None else {"id": "123_456"}
        self.error, self.sent, self.states_at_send = error, [], []

    def __call__(self, version, operation, path, *, params=None, token=None, app_secret=None, checkpoint, before_send=None):
        checkpoint()
        if before_send:
            before_send()
            self.states_at_send.append(SocialSchedule.objects.values_list("state", flat=True).order_by("-pk").first())
        self.sent.append((operation, path, params, token))
        if self.error:
            raise MetaError(self.error)
        return self.response


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}), DEBUG=True,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "meta-fixtures"}},
    META_SOCIAL_ENABLED=True, META_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class MetaScheduleTests(TransactionTestCase):
    setUp_content = content_fixtures.ContentTests.setUp
    record = content_fixtures.ContentTests.record

    def setUp(self):
        self.setUp_content()
        self.fields["kind"] = "social"
        self.fields["body"] = "Approved social text <b>stays literal</b>."
        draft = self.record(request_key="social-draft-0001")
        review = self.record(draft, request_key="social-review-001", state="review")
        self.approved = self.record(review, request_key="social-approved-1", state="approved", reason="Verified exact text.")
        app = MetaApplication.objects.create(app_id="1234567890", redirect_uri="https://app.example.com/api/publishing/meta/oauth/callback/",
            encrypted_secret=seal("application", "a" * 32))
        intent = MetaIntent.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            application=app, app_revision=app.revision, state_digest="c" * 64, session_digest="d" * 64, status="consumed",
            expires_at=timezone.now() + timedelta(minutes=10), used_at=timezone.now())
        self.connection = MetaConnection.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            intent=intent, application=app, page_id="9876543210", page_name="Example Page", page_tasks=["CREATE_CONTENT", "ANALYZE"],
            granted_scopes=["pages_manage_posts"], encrypted_credentials=seal("tokens", {"page_token": "P" * 40}),
            state="active", verified_at=timezone.now())

    def queue(self, key="social-schedule-1", when=None, **changes):
        when = when or (timezone.now() + timedelta(hours=2)).isoformat()
        with patch("publishing.meta_schedule.dispatch"):
            return queue_schedule(**{**dict(project=self.project, actor=self.owner, connection_id=self.connection.pk,
                connection_revision=self.connection.revision, revision_id=self.approved.pk, scheduled_for=when,
                timezone_name="Europe/Istanbul", request_key=key), **changes})

    def execute(self, schedule, fake):
        with patch("publishing.meta_schedule.graph_request", side_effect=fake):
            return execute_schedule(schedule.pk)

    def test_window_timezone_and_approval_are_required(self):
        for when in ((timezone.now() + timedelta(minutes=5)).isoformat(), (timezone.now() + timedelta(days=40)).isoformat(),
                     "2026-11-01T10:00:00"):
            with self.subTest(when=when), self.assertRaises(ValidationError):
                self.queue(when=when)
        with self.assertRaises(ValidationError):
            self.queue(timezone_name="Mars/Base")
        MetaConnection.objects.filter(pk=self.connection.pk).update(page_tasks=["ANALYZE"])
        with self.assertRaises(ValidationError):
            self.queue()

    def test_schedule_is_sent_once_natively_with_literal_text(self):
        schedule = self.queue()
        self.assertEqual(self.queue().pk, schedule.pk)
        with self.assertRaises(ValidationError):
            self.queue(key="social-schedule-2")  # one unresolved schedule per item
        fake = FakeGraph()
        self.assertTrue(self.execute(schedule, fake))
        self.assertEqual(fake.states_at_send, ["sending"])
        operation, path, params, token = fake.sent[0]
        self.assertEqual((operation, path, params["published"]), ("schedule", "/9876543210/feed", "false"))
        self.assertEqual(params["message"], "Approved social text <b>stays literal</b>.")
        self.assertEqual(int(params["scheduled_publish_time"]), int(schedule.scheduled_for.timestamp()))
        schedule.refresh_from_db()
        self.assertEqual((schedule.state, schedule.provider_post_id), ("scheduled", "123_456"))
        self.assertFalse(self.execute(schedule, FakeGraph()))

    def test_edited_text_or_lost_role_fails_before_sending(self):
        schedule = self.queue()
        self.record(self.approved, request_key="social-edit-0001", state="draft", body="Edited after approval")
        fake = FakeGraph()
        self.assertFalse(self.execute(schedule, fake))
        self.assertEqual(fake.sent, [])
        schedule.refresh_from_db()
        self.assertEqual((schedule.state, schedule.error_category), ("failed", "authority_or_approval_changed"))

    def test_unanswered_send_is_unknown_and_rejections_created_nothing(self):
        schedule = self.queue()
        self.assertFalse(self.execute(schedule, FakeGraph(error="request_outcome_unknown")))
        schedule.refresh_from_db()
        self.assertEqual(schedule.state, "outcome_unknown")
        SocialSchedule.objects.filter(pk=schedule.pk).update(state="failed")
        second = self.queue(key="social-schedule-3")
        self.assertFalse(self.execute(second, FakeGraph(error="request_rejected")))
        second.refresh_from_db()
        self.assertEqual(second.state, "failed")

    def test_recovery_never_resends(self):
        schedule = self.queue()
        SocialSchedule.objects.filter(pk=schedule.pk).update(state="sending", sent_at=timezone.now() - timedelta(minutes=10))
        with patch("publishing.meta_schedule.dispatch") as dispatch, \
                patch("publishing.meta_schedule.graph_request", side_effect=AssertionError("no request")):
            recover_schedules()
        dispatch.assert_not_called()
        schedule.refresh_from_db()
        self.assertEqual(schedule.state, "outcome_unknown")

    @override_settings(META_SOCIAL_ENABLED=False)
    def test_disabled_platform_refuses_scheduling(self):
        with self.assertRaises((MetaError, ValidationError, PermissionDenied)):
            self.queue()

    def insights(self, responses, **changes):
        def graph(version, operation, path, *, params=None, token=None, app_secret=None, checkpoint, before_send=None):
            checkpoint()
            value = responses.get(params["metric"], {"data": [{"values": [{"end_time": "2026-10-20T07:00:00+0000", "value": 5}]}]})
            if isinstance(value, Exception):
                raise value
            return value
        from .meta_schedule import collect_insights
        day = timezone.now().date() - timedelta(days=2)
        with patch("publishing.meta_schedule.graph_request", side_effect=graph):
            return collect_insights(**{**dict(project=self.project, actor=self.owner, connection_id=self.connection.pk,
                source="facebook_page", date_start=day.isoformat(), date_end=day.isoformat()), **changes})

    def test_insights_record_every_metric_or_label_it_unavailable(self):
        complete = self.insights({})
        self.assertEqual((sorted(complete.metrics), complete.unavailable),
            (["page_follows", "page_impressions_unique", "page_post_engagements"], []))
        partial = self.insights({"page_follows": MetaError("request_rejected")})
        self.assertNotIn("page_follows", partial.metrics)
        self.assertEqual(partial.unavailable, [{"metric": "page_follows", "category": "request_rejected"}])
        with self.assertRaises(MetaError):
            self.insights({"page_follows": MetaError("quota_limited")})

    def test_insight_windows_and_sources_are_bounded(self):
        today = timezone.now().date()
        for changes in ({"date_start": (today - timedelta(days=40)).isoformat(), "date_end": (today - timedelta(days=1)).isoformat()},
                        {"date_start": today.isoformat(), "date_end": today.isoformat()},
                        {"source": "instagram_account"}, {"source": "facebook_post", "schedule_id": 999}, {"source": "tiktok"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.insights({}, **changes)
        MetaConnection.objects.filter(pk=self.connection.pk).update(page_tasks=["CREATE_CONTENT"])
        with self.assertRaises(PermissionDenied):
            self.insights({})
