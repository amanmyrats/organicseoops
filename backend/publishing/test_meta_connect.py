from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings

from tenancy.models import AuditEvent
from tenancy.services import create_organization, create_project
from .meta import begin_consent, complete_consent, connection_payload, disconnect, seal, select_page
from .meta_models import MetaApplication, MetaConnection
from .meta_transport import MetaError

CALLBACK = "https://app.example.com/api/publishing/meta/oauth/callback/"
SESSION = "s" * 32
PAGE = {"id": "111", "name": "Example Page", "access_token": "PAGETOKEN" * 4, "tasks": ["ANALYZE", "CREATE_CONTENT"],
        "instagram_business_account": {"id": "222", "username": "example"}}


class FakeGraph:
    def __init__(self, pages=None, permissions=None, revoke=None):
        self.pages = [PAGE] if pages is None else pages
        self.permissions = permissions or [{"permission": "pages_manage_posts", "status": "granted"},
                                           {"permission": "unrelated_scope", "status": "granted"}]
        self.revoke, self.calls = revoke or {"success": True}, []

    def __call__(self, version, operation, path, *, params=None, token=None, app_secret=None, checkpoint, before_send=None):
        checkpoint(); self.calls.append(operation)
        if operation == "token":
            return {"access_token": ("SHORT" if "code" in params else "LONGLIVED") * 5}
        if operation == "permissions":
            return {"data": self.permissions}
        if operation == "accounts":
            return {"data": self.pages}
        if operation == "revoke":
            if isinstance(self.revoke, Exception):
                raise self.revoke
            return self.revoke
        raise AssertionError(operation)


@override_settings(META_SOCIAL_ENABLED=True, META_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class MetaConnectionTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("meta@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Meta org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Meta project",
            canonical_origin="https://meta.example.com")
        MetaApplication.objects.create(app_id="1234567890", redirect_uri=CALLBACK, encrypted_secret=seal("application", "a" * 32))

    def connect(self, fake=None):
        url = begin_consent(project=self.project, actor=self.owner, session_key=SESSION)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("publishing.meta.graph_request", side_effect=fake or FakeGraph()):
            return complete_consent(actor=self.owner, session_key=SESSION, state=state, callback_url=CALLBACK, code="authcode-123")

    def test_consent_keeps_only_requested_scopes_and_offers_pages_without_tokens(self):
        connection = self.connect()
        self.assertEqual((connection.state, connection.granted_scopes), ("selecting", ["pages_manage_posts"]))
        self.assertEqual(connection.candidates, [{"id": "111", "name": "Example Page", "tasks": ["ANALYZE", "CREATE_CONTENT"],
            "instagram_username": "example"}])
        self.assertNotIn("PAGETOKEN", str(connection_payload(connection)))
        self.assertNotIn("LONGLIVED", connection.encrypted_credentials)
        with self.assertRaises(ValidationError):
            begin_consent(project=self.project, actor=self.owner, session_key=SESSION)

    def test_state_is_bound_to_session_actor_and_callback(self):
        url = begin_consent(project=self.project, actor=self.owner, session_key=SESSION)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("publishing.meta.graph_request", side_effect=AssertionError("no network")):
            for changes in ({"session_key": "t" * 32}, {"callback_url": "https://evil.example.com/api/publishing/meta/oauth/callback/"}):
                with self.subTest(changes=list(changes)), self.assertRaises(PermissionDenied):
                    complete_consent(**{**dict(actor=self.owner, session_key=SESSION, state=state, callback_url=CALLBACK,
                        code="authcode-123"), **changes})
            with self.assertRaises(PermissionDenied):
                complete_consent(actor=self.owner, session_key=SESSION, state="x" * 40, callback_url=CALLBACK, code="authcode-123")

    def test_no_manageable_pages_deletes_the_token_locally(self):
        with self.assertRaises(MetaError):
            self.connect(FakeGraph(pages=[]))
        connection = MetaConnection.objects.get()
        self.assertEqual((connection.state, connection.encrypted_credentials), ("disconnected", ""))

    def test_page_selection_activates_with_page_token_and_clears_candidates(self):
        connection = self.connect()
        with self.assertRaises(ValidationError):
            select_page(connection_id=connection.pk, actor=self.owner, expected_revision=connection.revision, page_id="999")
        with patch("publishing.meta.graph_request", side_effect=FakeGraph()):
            active = select_page(connection_id=connection.pk, actor=self.owner, expected_revision=connection.revision, page_id="111")
        self.assertEqual((active.state, active.page_id, active.candidates, active.instagram_user_id), ("active", "111", [], "222"))
        self.assertTrue(connection_payload(active)["can_schedule"])
        self.assertTrue(AuditEvent.objects.filter(details__kind="meta_page_connected").exists())

    def test_disconnect_always_deletes_tokens_and_records_remote_evidence(self):
        connection = self.connect()
        with patch("publishing.meta.graph_request", side_effect=FakeGraph(revoke=MetaError("provider_unavailable"))):
            result = disconnect(connection_id=connection.pk, actor=self.owner, expected_revision=connection.revision)
        self.assertEqual((result.state, result.encrypted_credentials, result.disconnect_evidence),
            ("disconnected", "", "remote_revocation_unconfirmed"))
        second = self.connect()
        with patch("publishing.meta.graph_request", side_effect=FakeGraph()):
            self.assertEqual(disconnect(connection_id=second.pk, actor=self.owner, expected_revision=second.revision).disconnect_evidence,
                "remote_app_authorization_revoked")
