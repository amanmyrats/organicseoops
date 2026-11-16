from datetime import timedelta
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs import test_content as content_fixtures
from tenancy.models import AuditEvent, ProjectOriginVerification
from .models import WordPressConnection, WordPressPublication
from .wordpress import (change_mode, connect, disconnect, execute_publication, queue_publication, reconcile,
    recover_publications, render)
from .wordpress_transport import WordPressError

PASSWORD = "abcd EFGH ijkl MNOP qrst UVWX"
AUTHOR = {"id": 7, "roles": ["author"], "capabilities": {"edit_posts": True, "publish_posts": True, "upload_files": True}}
UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"


class FakeSite:
    """Scripted WordPress REST responses; records what would have been sent."""
    def __init__(self, **responses):
        self.responses = {"me": AUTHOR, "introspect": {"uuid": UUID}, "revoke": {"deleted": True},
            "create": {"id": 41, "status": "draft", "link": "https://content.example.com/?p=41", "modified_gmt": "2026-10-22T10:00:00"},
            "update": {"id": 41, "status": "publish", "link": "https://content.example.com/post-41", "modified_gmt": "2026-10-22T11:00:00"},
            "find": [], **responses}
        self.sent, self.states_at_send = [], []

    def __call__(self, site_url, operation, path, *, username, password, checkpoint, payload=None, before_send=None):
        checkpoint()
        if before_send is not None:
            before_send()
            self.states_at_send.append(WordPressPublication.objects.values_list("state", flat=True).order_by("-pk").first())
        self.sent.append((operation, path, payload, username, password))
        value = self.responses[operation]
        if isinstance(value, Exception):
            raise value
        return value


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}), DEBUG=True,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "wordpress-fixtures"}},
    WORDPRESS_PUBLISHING_ENABLED=True, WORDPRESS_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class WordPressPublicationTests(TransactionTestCase):
    setUp_content = content_fixtures.ContentTests.setUp
    record = content_fixtures.ContentTests.record

    def setUp(self):
        self.setUp_content()
        self.origin = self.project.canonical_origin
        self.site = self.origin + "/blog"
        ProjectOriginVerification.objects.create(organization=self.project.organization, project=self.project, origin=self.origin,
            challenge_digest="a" * 64, state=ProjectOriginVerification.State.VERIFIED, verified_at=timezone.now())
        draft = self.record()
        review = self.record(draft, request_key="content-review-001", state="review")
        self.approved = self.record(review, request_key="content-approved-001", state="approved", reason="Verified exact text.")

    def connect(self, fake=None, **changes):
        fake = fake or FakeSite()
        with patch("publishing.wordpress.wordpress_request", side_effect=fake):
            return connect(**{**dict(project=self.project, actor=self.owner, site_url=self.site, username="author",
                password=PASSWORD, mode="publish"), **changes})

    def queue(self, connection, key="wordpress-publication-1", **changes):
        with patch("publishing.wordpress.dispatch"):
            return queue_publication(**{**dict(project=self.project, actor=self.owner, connection_id=connection.pk,
                connection_revision=connection.revision, revision_id=self.approved.pk, target_status="draft",
                request_key=key, confirm_live=False), **changes})

    def execute(self, publication, fake):
        with patch("publishing.wordpress.wordpress_request", side_effect=fake):
            return execute_publication(publication.pk)

    def test_connect_requires_verified_destination_and_refuses_broad_credentials(self):
        with self.assertRaises(PermissionDenied):
            self.connect(site_url="https://elsewhere.example.com")
        for broad in ({**AUTHOR, "roles": ["administrator"]}, {**AUTHOR, "roles": ["editor"]},
                      {**AUTHOR, "capabilities": {**AUTHOR["capabilities"], "manage_options": True}}):
            with self.subTest(broad=broad["roles"]), self.assertRaises(WordPressError) as raised:
                self.connect(FakeSite(me=broad))
            self.assertEqual(raised.exception.category, "credential_too_broad")
        with self.assertRaises(WordPressError):
            self.connect(FakeSite(me={**AUTHOR, "capabilities": {"edit_posts": True}}), mode="publish")
        self.assertFalse(WordPressConnection.objects.exists())
        connection = self.connect()
        self.assertTrue(connection.can_publish)
        self.assertNotIn(PASSWORD, connection.encrypted_credentials)
        self.assertTrue(AuditEvent.objects.filter(details__kind="wordpress_connected", details__connection_id=connection.pk).exists())
        with self.assertRaises(ValidationError):
            self.connect()

    def test_live_publication_needs_publish_mode_and_explicit_confirmation(self):
        connection = change_mode(connection_id=self.connect(mode="draft").pk, actor=self.owner, expected_revision=1, mode="draft")
        with self.assertRaises(ValidationError):
            self.queue(connection, target_status="publish", confirm_live=True)
        connection = change_mode(connection_id=connection.pk, actor=self.owner, expected_revision=connection.revision, mode="publish")
        with self.assertRaises(ValidationError):
            self.queue(connection, target_status="publish", confirm_live=False)
        publication = self.queue(connection, target_status="publish", confirm_live=True)
        self.assertEqual(self.queue(connection, target_status="publish", confirm_live=True).pk, publication.pk)

    def test_only_latest_human_approved_revision_is_publishable(self):
        connection = self.connect()
        edited = self.record(self.approved, request_key="content-edit-after-1", state="draft", body="Edited later")
        with self.assertRaises(ValidationError):
            self.queue(connection)
        with self.assertRaises((ValidationError, PermissionDenied)):
            self.queue(connection, revision_id=edited.pk)

    def test_state_commits_sending_before_the_write_and_records_the_post(self):
        connection = self.connect()
        publication = self.queue(connection)
        fake = FakeSite()
        self.assertTrue(self.execute(publication, fake))
        self.assertEqual(fake.states_at_send, ["sending"])
        operation, path, payload, *_ = fake.sent[-1]
        self.assertEqual((operation, path, payload["status"]), ("create", "/wp/v2/posts", "draft"))
        self.assertNotIn("<script>", payload["content"])
        self.assertIn("&lt;script&gt;", payload["content"])
        self.assertIn(f"<!-- {publication.marker} -->", payload["content"])
        publication.refresh_from_db()
        self.assertEqual((publication.state, publication.provider_post_id), ("succeeded", 41))
        self.assertFalse(self.execute(publication, FakeSite()))  # never sent twice

    def test_approval_change_before_send_fails_without_any_request(self):
        connection = self.connect()
        publication = self.queue(connection)
        self.record(self.approved, request_key="content-edit-after-2", state="draft", body="Edited before send")
        fake = FakeSite()
        self.assertFalse(self.execute(publication, fake))
        self.assertEqual(fake.sent, [])
        publication.refresh_from_db()
        self.assertEqual((publication.state, publication.error_category), ("failed", "authority_or_approval_changed"))

    def test_unanswered_write_blocks_new_attempts_until_marker_reconciliation(self):
        connection = self.connect()
        publication = self.queue(connection)
        self.assertFalse(self.execute(publication, FakeSite(create=WordPressError("request_outcome_unknown"))))
        publication.refresh_from_db()
        self.assertEqual(publication.state, "outcome_unknown")
        with self.assertRaises(ValidationError):
            self.queue(connection, key="wordpress-publication-2")
        with self.assertRaises(ValidationError):  # too early to search
            reconcile(publication_id=publication.pk, actor=self.owner)
        WordPressPublication.objects.filter(pk=publication.pk).update(sent_at=timezone.now() - timedelta(minutes=5))
        found = {"id": 41, "status": "draft", "link": "https://content.example.com/?p=41", "modified_gmt": "2026-10-22T10:00:00",
            "content": {"raw": f"text\n<!-- {publication.marker} -->"}}
        with patch("publishing.wordpress.wordpress_request", side_effect=FakeSite(find=[found])):
            result = reconcile(publication_id=publication.pk, actor=self.owner)
        self.assertEqual((result.state, result.provider_post_id), ("reconciled_found", 41))
        retry = self.queue(connection, key="wordpress-publication-3")
        self.assertEqual((retry.operation, retry.target_post_id), ("update", 41))

    def test_duplicate_marker_matches_stay_unknown_and_absence_is_recorded(self):
        connection = self.connect()
        publication = self.queue(connection)
        self.execute(publication, FakeSite(create=WordPressError("provider_unavailable")))
        WordPressPublication.objects.filter(pk=publication.pk).update(sent_at=timezone.now() - timedelta(minutes=5))
        match = {"id": 41, "status": "draft", "content": {"raw": f"<!-- {publication.marker} -->"}}
        with patch("publishing.wordpress.wordpress_request", side_effect=FakeSite(find=[match, {**match, "id": 42}])), \
                self.assertRaises(WordPressError):
            reconcile(publication_id=publication.pk, actor=self.owner)
        publication.refresh_from_db()
        self.assertEqual(publication.state, "outcome_unknown")
        with patch("publishing.wordpress.wordpress_request", side_effect=FakeSite(find=[])):
            self.assertEqual(reconcile(publication_id=publication.pk, actor=self.owner).state, "reconciled_absent")

    def test_rejected_write_created_nothing_and_allows_a_new_attempt(self):
        connection = self.connect()
        publication = self.queue(connection)
        self.assertFalse(self.execute(publication, FakeSite(create=WordPressError("request_rejected"))))
        publication.refresh_from_db()
        self.assertEqual((publication.state, publication.error_category), ("failed", "request_rejected"))
        self.assertEqual(self.queue(connection, key="wordpress-publication-4").operation, "create")

    def test_recovery_marks_stale_sending_unknown_and_redispatches_stale_queued(self):
        connection = self.connect()
        sending = self.queue(connection)
        WordPressPublication.objects.filter(pk=sending.pk).update(state="sending", sent_at=timezone.now() - timedelta(minutes=10))
        with patch("publishing.wordpress.dispatch") as dispatch:
            self.assertEqual(recover_publications(), {"unknown": 1, "redispatched": 0})
        dispatch.assert_not_called()
        sending.refresh_from_db()
        self.assertEqual(sending.state, "outcome_unknown")

    def test_disconnect_always_deletes_local_credentials_and_records_remote_evidence(self):
        connection = self.connect()
        with patch("publishing.wordpress.wordpress_request", side_effect=FakeSite(revoke=WordPressError("provider_unavailable"))):
            result = disconnect(connection_id=connection.pk, actor=self.owner, expected_revision=connection.revision)
        self.assertEqual((result.state, result.encrypted_credentials, result.disconnect_evidence),
            ("disconnected", "", "remote_revocation_unconfirmed"))
        second = self.connect()
        with patch("publishing.wordpress.wordpress_request", side_effect=FakeSite()):
            result = disconnect(connection_id=second.pk, actor=self.owner, expected_revision=second.revision)
        self.assertEqual(result.disconnect_evidence, "remote_application_password_deleted")

    def test_render_escapes_markup_and_keeps_paragraphs(self):
        rendered = render(self.approved, "seoops-" + "0" * 32)
        self.assertTrue(rendered["content"].startswith("<p>&lt;script&gt;untrusted()&lt;/script&gt;<br>"))
        self.assertEqual(rendered["excerpt"], self.approved.meta_description)

    def test_security_review_custom_roles_and_unfiltered_html_are_refused(self):
        for broad in ({**AUTHOR, "roles": ["shop_manager"]}, {**AUTHOR, "roles": []},
                      {**AUTHOR, "capabilities": {**AUTHOR["capabilities"], "unfiltered_html": True}}):
            with self.subTest(broad=broad["roles"]), self.assertRaises(WordPressError) as raised:
                self.connect(FakeSite(me=broad))
            self.assertEqual(raised.exception.category, "credential_too_broad")
        contributor = {"id": 8, "roles": ["contributor"], "capabilities": {"edit_posts": True}}
        self.assertFalse(self.connect(FakeSite(me=contributor), mode="draft").can_publish)

    def test_security_review_title_and_excerpt_are_escaped(self):
        self.approved.title, self.approved.meta_description = "<script>t()</script>", "<img src=x onerror=y>"
        rendered = render(self.approved, "seoops-" + "0" * 32)
        self.assertEqual(rendered["title"], "&lt;script&gt;t()&lt;/script&gt;")
        self.assertNotIn("<img", rendered["excerpt"])

    def test_security_review_reconcile_rechecks_verified_destination(self):
        connection = self.connect()
        publication = self.queue(connection)
        self.execute(publication, FakeSite(create=WordPressError("provider_unavailable")))
        WordPressPublication.objects.filter(pk=publication.pk).update(sent_at=timezone.now() - timedelta(minutes=5))
        ProjectOriginVerification.objects.filter(project=self.project).update(state=ProjectOriginVerification.State.REVOKED, revoked_at=timezone.now())
        fake = FakeSite()
        with patch("publishing.wordpress.wordpress_request", side_effect=fake), self.assertRaises(PermissionDenied):
            reconcile(publication_id=publication.pk, actor=self.owner)
        self.assertEqual(fake.sent, [])

    def test_security_review_long_text_is_refused_not_truncated(self):
        connection = self.connect()
        self.fields["body"] = "\n\n".join(f"Paragraph {index}" for index in range(401))
        draft = self.record(self.approved, request_key="content-long-draft", state="draft")
        review = self.record(draft, request_key="content-long-review", state="review")
        self.approved = self.record(review, request_key="content-long-approve", state="approved", reason="Long text.")
        with self.assertRaises(ValidationError):
            self.queue(connection, key="wordpress-long-0001")

    @override_settings(WORDPRESS_PUBLISHING_ENABLED=False)
    def test_disabled_platform_refuses_connections(self):
        with self.assertRaises(ValidationError):
            self.connect()
