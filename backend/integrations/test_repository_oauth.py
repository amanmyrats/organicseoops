from datetime import timedelta
import json
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import AuditEvent
from tenancy.services import create_organization, create_project
from .repository_models import RepositoryApplication, RepositoryConsent, RepositoryGrant
from . import repository_oauth
from .repository_oauth import (begin_consent, complete_consent, grant_current, report_grant_revoked, revoke_grant, seal,
    verify_grant_source)
from .repository_transport import RepositoryError

SHA = "a" * 40
SESSION = "S" * 32
REPO = "example-org/site"


class FakeGitHub:
    """Least-privilege installation for repository 77 owned by account 5 unless told otherwise."""
    def __init__(self, *, permissions=None, push=False, extra_installation=False, token="ghu_" + "t" * 20, commit=SHA):
        self.permissions = permissions or {"contents": "read", "metadata": "read"}
        self.push, self.extra, self.token, self.commit, self.calls = push, extra_installation, token, commit, []

    def __call__(self, path, *, token=None, exchange=None, revoke=None, basic=None, checkpoint, **_kwargs):
        checkpoint(); self.calls.append(path)
        if exchange is not None:
            return {"access_token": self.token, "refresh_token": "ghr_" + "r" * 20, "token_type": "bearer", "expires_in": 28800}
        if revoke is not None:
            return {"revoked": True}
        if path == "/user":
            return {"id": 9}
        if path == "/repos/" + REPO:
            return {"id": 77, "full_name": REPO, "disabled": False, "owner": {"id": 5}, "permissions": {"pull": True, "push": self.push}}
        if path.startswith("/user/installations"):
            install = {"id": 300, "app_id": 1234, "account": {"id": 5}, "suspended_at": None, "permissions": self.permissions}
            rows = [install, {**install, "id": 301}] if self.extra else [install]
            return {"total_count": len(rows), "installations": rows}
        if "/git/commits/" in path:
            return {"sha": self.commit}
        raise AssertionError(path)


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), DEBUG=True)
class RepositoryConsentTests(TransactionTestCase):
    def setUp(self):
        network = patch("socket.create_connection", side_effect=AssertionError("no real network in repository tests"))
        network.start(); self.addCleanup(network.stop)
        self.owner = get_user_model().objects.create_user("repo@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Repository org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Repository project",
            canonical_origin="https://repo.example.com")
        self.app = RepositoryApplication.objects.create(key="primary", app_id=1234, client_id="Iv1.0123456789abcdef",
            redirect_uri="https://app.example.com/api/integrations/repository/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "s" * 40}))

    def connect(self, fake=None, **changes):
        url = begin_consent(**{**dict(project=self.project, actor=self.owner, session_key=SESSION, repository=REPO,
            repository_id=77, commit_sha=SHA, acknowledge_read_only_access=True), **changes})
        query = parse_qs(urlsplit(url).query)
        self.assertEqual((query["code_challenge_method"], query["repository_id"]), (["S256"], ["77"]))
        fake = fake or FakeGitHub()
        # _provider_identity binds github_request as a default argument; patch both so no request leaves the test.
        with patch("integrations.repository_oauth.github_request", side_effect=fake), \
                patch.object(repository_oauth._provider_identity, "__kwdefaults__", {"request": fake}):
            return complete_consent(actor=self.owner, session_key=SESSION, state=query["state"][0],
                callback_url=self.app.redirect_uri, code="code-12345678")

    def test_selection_and_acknowledgement_are_exact(self):
        for changes in ({"commit_sha": "A" * 40}, {"commit_sha": "abc"}, {"repository": "../x"}, {"repository_id": 0},
                        {"acknowledge_read_only_access": "yes"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                begin_consent(**{**dict(project=self.project, actor=self.owner, session_key=SESSION, repository=REPO,
                    repository_id=77, commit_sha=SHA, acknowledge_read_only_access=True), **changes})
        self.assertFalse(RepositoryConsent.objects.exists())

    def test_read_only_grant_binds_user_installation_repository_and_commit(self):
        grant = self.connect()
        self.assertEqual((grant.state, grant.github_user_id, grant.installation_id, grant.commit_sha), ("active", 9, 300, SHA))
        self.assertNotIn("ghu_", grant.encrypted_tokens)
        self.assertTrue(grant_current(grant))
        self.assertFalse(grant_current(grant, purpose="write"))
        self.assertTrue(AuditEvent.objects.filter(details__kind="repository_readonly_connected").exists())
        source = verify_grant_source(grant, request=FakeGitHub())
        self.assertEqual(source["permissions"], {"contents": "read", "metadata": "read"})

    def test_broader_or_ambiguous_installations_and_wrong_commits_are_refused(self):
        for fake in (FakeGitHub(permissions={"contents": "write", "metadata": "read"}),
                     FakeGitHub(permissions={"contents": "read", "metadata": "read", "issues": "read"}),
                     FakeGitHub(extra_installation=True), FakeGitHub(commit="b" * 40), FakeGitHub(token="gho_" + "t" * 20)):
            RepositoryConsent.objects.all().update(user_reported_revoked_at=timezone.now())
            RepositoryGrant.objects.all().update(state="revoked", encrypted_tokens="", revoked_at=timezone.now())
            with self.subTest(fake=vars(fake).get("permissions")), self.assertRaises(RepositoryError):
                self.connect(fake)
            self.assertIn("/user/installations?per_page=100" if fake.token.startswith("ghu_") else "/login/oauth/access_token",
                fake.calls[-2:] + fake.calls[:1])  # refused by the fake's data, not by a real network failure
            self.assertEqual(RepositoryGrant.objects.latest("pk").state, "revocation_pending")

    def test_identity_change_after_connection_blocks_source_access(self):
        grant = self.connect()
        changed = FakeGitHub(); changed.calls = []
        with self.assertRaises(RepositoryError):
            verify_grant_source(grant, request=lambda path, **kw: {"id": 10} if path == "/user" else changed(path, **kw))

    def test_revocation_keeps_refresh_cleanup_pending_until_human_report(self):
        grant = self.connect()
        with self.assertRaises(ValidationError):
            revoke_grant(grant_id=grant.pk, actor=self.owner, expected_revision=grant.revision + 5)
        with patch("integrations.repository_oauth.github_request", side_effect=FakeGitHub()):
            pending = revoke_grant(grant_id=grant.pk, actor=self.owner, expected_revision=grant.revision)
        self.assertEqual((pending.state, pending.revocation_evidence), ("revocation_pending", "access_revoked_refresh_unconfirmed"))
        self.assertFalse(grant_current(pending))
        with self.assertRaises(ValidationError):  # too soon after creation
            report_grant_revoked(grant_id=grant.pk, actor=self.owner)
        RepositoryGrant.objects.filter(pk=grant.pk).update(created_at=timezone.now() - timedelta(hours=1))
        revoked = report_grant_revoked(grant_id=grant.pk, actor=self.owner)
        self.assertEqual((revoked.state, revoked.encrypted_tokens, revoked.revocation_evidence),
            ("revoked", "", "human_reported_not_provider_verified"))

    def test_consent_cannot_be_completed_by_another_session(self):
        url = begin_consent(project=self.project, actor=self.owner, session_key=SESSION, repository=REPO, repository_id=77,
            commit_sha=SHA, acknowledge_read_only_access=True)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("integrations.repository_oauth.github_request", side_effect=AssertionError("no network")), self.assertRaises(PermissionDenied):
            complete_consent(actor=self.owner, session_key="T" * 32, state=state, callback_url=self.app.redirect_uri, code="code-12345678")
