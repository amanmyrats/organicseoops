from datetime import timedelta
from hashlib import sha256
import hmac
import json
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import AuditEvent, MembershipRole, OrganizationMembership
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
    def __init__(self, *, permissions=None, push=False, extra_installation=False, token="ghu_" + "t" * 20, commit=SHA,
                 app_id=1234, repo=None):
        self.permissions = permissions or {"contents": "read", "metadata": "read"}
        self.push, self.extra, self.token, self.commit, self.calls = push, extra_installation, token, commit, []
        self.app_id, self.repo = app_id, repo or {}

    def __call__(self, path, *, token=None, exchange=None, revoke=None, basic=None, checkpoint, **_kwargs):
        checkpoint(); self.calls.append(path)
        if exchange is not None:
            return {"access_token": self.token, "refresh_token": "ghr_" + "r" * 20, "token_type": "bearer", "expires_in": 28800}
        if revoke is not None:
            return {"revoked": True}
        if path == "/user":
            return {"id": 9}
        if path == "/repos/" + REPO:
            return {"id": 77, "full_name": REPO, "disabled": False, "owner": {"id": 5}, "permissions": {"pull": True, "push": self.push},
                    **self.repo}
        if path.startswith("/user/installations"):
            install = {"id": 300, "app_id": self.app_id, "account": {"id": 5}, "suspended_at": None, "permissions": self.permissions}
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


ISSUES = {"issues": "write", "metadata": "read"}
OPEN_REPO = {"has_issues": True, "archived": False}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), DEBUG=True)
class RepositoryIssuesGrantTests(TransactionTestCase):
    """C11.1c: a third least-privilege App that may only open issues; it binds no commit and reads no code."""

    def setUp(self):
        network = patch("socket.create_connection", side_effect=AssertionError("no real network in repository tests"))
        network.start(); self.addCleanup(network.stop)
        self.owner = get_user_model().objects.create_user("issues@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Issues org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Issues project",
            canonical_origin="https://issues.example.com")
        self.primary = RepositoryApplication.objects.create(key="primary", app_id=1234, client_id="Iv1.0123456789abcdef",
            redirect_uri="https://app.example.com/api/integrations/repository/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "s" * 40}))
        self.issues = RepositoryApplication.objects.create(key="issues", app_id=5678, client_id="Iv1.issues0123456789",
            redirect_uri="https://app.example.com/api/integrations/repository/issues/oauth/callback/",
            encrypted_secrets=seal("application", {"client_secret": "i" * 40, "webhook_secret": "w" * 40}))

    def connect(self, fake, *, purpose="issues", commit_sha="", app=None):
        app = app or self.issues
        url = begin_consent(project=self.project, actor=self.owner, session_key=SESSION, repository=REPO, repository_id=77,
            commit_sha=commit_sha, acknowledge_read_only_access=True, purpose=purpose)
        state = parse_qs(urlsplit(url).query)["state"][0]
        with patch("integrations.repository_oauth.github_request", side_effect=fake), \
                patch.object(repository_oauth._provider_identity, "__kwdefaults__", {"request": fake}):
            return complete_consent(actor=self.owner, session_key=SESSION, state=state, callback_url=app.redirect_uri,
                code="code-12345678", purpose=purpose)

    def reset(self):
        RepositoryConsent.objects.all().update(user_reported_revoked_at=timezone.now())
        RepositoryGrant.objects.all().update(state="revoked", encrypted_tokens="", revoked_at=timezone.now())

    def test_issues_grant_binds_exact_issue_permission_without_a_commit(self):
        # The issues purpose takes no commit, and the code purposes still need one.
        for purpose, commit in (("issues", SHA), ("issues", "0" * 39), ("primary", ""), ("unknown", "")):
            with self.subTest(purpose=purpose, commit=commit), self.assertRaises(ValidationError):
                begin_consent(project=self.project, actor=self.owner, session_key=SESSION, repository=REPO,
                    repository_id=77, commit_sha=commit, acknowledge_read_only_access=True, purpose=purpose)
        self.assertFalse(RepositoryConsent.objects.exists())
        with self.assertRaises(ValidationError):  # an issues App needs its own exact callback path
            RepositoryApplication(key="issues", app_id=9999, client_id="Iv1.other", encrypted_secrets="v1:x",
                redirect_uri="https://app.example.com/api/integrations/repository/oauth/callback/").clean()

        fake = FakeGitHub(permissions=ISSUES, app_id=5678, repo=OPEN_REPO, commit="never-read")
        grant = self.connect(fake)
        self.assertEqual((grant.state, grant.commit_sha, grant.installation_id, grant.application.key), ("active", "", 300, "issues"))
        self.assertFalse(any("/git/" in path for path in fake.calls))  # no code or commit request at all
        self.assertTrue(grant_current(grant, purpose="issues"))
        self.assertFalse(grant_current(grant) or grant_current(grant, purpose="write"))
        event = AuditEvent.objects.get(details__kind="repository_issues_connected")
        self.assertEqual((event.details["permission"], event.details["commit_sha"]), ("issues_write", ""))
        source = verify_grant_source(grant, request=FakeGitHub(permissions=ISSUES, app_id=5678, repo=OPEN_REPO), purpose="issues")
        self.assertEqual(source["permissions"], ISSUES)
        with self.assertRaises(PermissionDenied):  # an issues grant is never a code source
            verify_grant_source(grant, request=FakeGitHub(permissions=ISSUES, app_id=5678, repo=OPEN_REPO))

        # Broader or other-App installations, and repositories without open issues, are refused.
        for fake in (FakeGitHub(permissions={**ISSUES, "contents": "read"}, app_id=5678, repo=OPEN_REPO),
                     FakeGitHub(permissions={**ISSUES, "pull_requests": "write"}, app_id=5678, repo=OPEN_REPO),
                     FakeGitHub(permissions={"issues": "read", "metadata": "read"}, app_id=5678, repo=OPEN_REPO),
                     FakeGitHub(permissions=ISSUES, app_id=1234, repo=OPEN_REPO),
                     FakeGitHub(permissions=ISSUES, app_id=5678, repo={"has_issues": False, "archived": False}),
                     FakeGitHub(permissions=ISSUES, app_id=5678, repo={"has_issues": True, "archived": True}),
                     FakeGitHub(permissions=ISSUES, app_id=5678)):
            self.reset()
            with self.subTest(permissions=fake.permissions, app=fake.app_id, repo=fake.repo), self.assertRaises(RepositoryError):
                self.connect(fake)
            self.assertIn("/user/installations?per_page=100", fake.calls)
            self.assertEqual(RepositoryGrant.objects.latest("pk").state, "revocation_pending")

        # A read-only grant to the same repository is never usable for issues.
        self.reset()
        readonly = self.connect(FakeGitHub(), purpose="primary", commit_sha=SHA, app=self.primary)
        self.assertTrue(grant_current(readonly))
        self.assertFalse(grant_current(readonly, purpose="issues"))

    def test_issues_consent_route_takes_no_commit_and_uses_the_issues_app(self):
        self.client.force_login(self.owner)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/repositories/"
        fields = {"repository": REPO, "repository_id": 77, "acknowledge_issue_creation_access": True}
        for body in ({**fields, "commit_sha": SHA}, {**fields, "acknowledge_issue_creation_access": "yes"},
                     {"repository": REPO, "repository_id": 77, "acknowledge_read_only_access": True}):
            with self.subTest(body=sorted(body)):
                self.assertEqual(self.client.post(base + "issues-consent/", body, content_type="application/json").status_code, 409)
        response = self.client.post(base + "issues-consent/", fields, content_type="application/json")
        self.assertEqual(response.status_code, 200, response.content)
        query = parse_qs(urlsplit(response.json()["authorization_url"]).query)
        self.assertEqual((query["client_id"], query["redirect_uri"]), ([self.issues.client_id], [self.issues.redirect_uri]))
        consent = RepositoryConsent.objects.get()
        self.assertEqual((consent.application.key, consent.commit_sha, consent.status), ("issues", "", "pending"))
        listed = self.client.get(base).json()
        self.assertTrue(listed["issues_configured"])

        # A viewer may not start consent; a non-member does not see the project.
        viewer = get_user_model().objects.create_user("issues-viewer@example.com", password="test-password")
        EmailAddress.objects.create(user=viewer, email=viewer.email, verified=True, primary=True)
        OrganizationMembership.objects.create(organization=self.organization, user=viewer, role=MembershipRole.VIEWER)
        stranger = get_user_model().objects.create_user("issues-stranger@example.com", password="test-password")
        for user, status in ((viewer, 403), (stranger, 404)):
            client = Client(); client.force_login(user)
            with self.subTest(status=status):
                self.assertEqual(client.post(base + "issues-consent/", fields, content_type="application/json").status_code, status)
        self.assertEqual(RepositoryConsent.objects.count(), 1)

        # The issues callback and webhook routes reach the view with the issues purpose.
        self.assertEqual(Client().get("/api/integrations/repository/issues/oauth/callback/?state=x").status_code, 303)
        hook, body = "/api/integrations/repository/issues/webhook/", b'{"zen":"ping"}'
        self.assertEqual(Client().post(hook, body, content_type="application/json").status_code, 400)  # unsigned
        signature = "sha256=" + hmac.new(b"w" * 40, body, sha256).hexdigest()  # signed with the issues App's secret only
        self.assertEqual(Client().post(hook, body, content_type="application/json", headers={
            "X-Hub-Signature-256": signature, "X-GitHub-Event": "ping"}).json(), {"received": True})

    def test_create_issue_request_is_exact_and_its_receipt_is_bound_to_the_repository(self):
        from . import repository_transport as transport
        token, path = "ghu_" + "t" * 20, "/repos/" + REPO + "/issues"
        good = {"title": "SEO finding: missing title on /pricing", "body": "Detector: missing_title\nSubject: /pricing"}
        checkpoint = lambda: (_ for _ in ()).throw(AssertionError("refused before any network step"))
        for bad_path, payload, before_send in (
                (path, {**good, "labels": ["seo"]}, lambda: None), (path, {**good, "assignees": ["someone"]}, lambda: None),
                (path, {"title": good["title"]}, lambda: None), ("/repos/" + REPO + "/pulls", good, lambda: None),
                ("/repos/" + REPO + "/issues/1/comments", good, lambda: None), (path, {**good, "title": ""}, lambda: None),
                (path, {**good, "title": "a\nb"}, lambda: None), (path, {**good, "title": " padded"}, lambda: None),
                (path, {**good, "title": "x" * 257}, lambda: None), (path, {**good, "body": "x" * 65537}, lambda: None),
                (path, {**good, "body": 5}, lambda: None), (path, good, None)):
            with self.subTest(path=bad_path, payload=sorted(payload), before_send=before_send), \
                    self.assertRaisesRegex(RepositoryError, "invalid_publication_request"):
                transport.github_request(bad_path, token=token, checkpoint=checkpoint, before_send=before_send,
                    write={"operation": "create_issue", "payload": payload})

        events = []

        class Response:
            status = 201
            def getheaders(self):
                return [("Content-Type", "application/json; charset=utf-8")]

        class Connection:
            def connect(self): events.append("connect")
            def request(self, method, sent_path, body, headers): events.append((method, sent_path, json.loads(body), headers))
            def getresponse(self): return Response()
            def close(self): events.append("close")

        created = {"number": 12, "html_url": "https://github.com/Example-Org/Site/issues/12", "state": "open",
                   "repository_url": "https://api.github.com/repos/Example-Org/Site"}
        with patch.object(transport, "_resolve_public_addresses", return_value=["192.0.2.1"]), \
                patch.object(transport, "_connection_factory", return_value=Connection()), \
                patch.object(transport, "_set_socket_timeout"), \
                patch.object(transport, "_read_body", return_value=json.dumps(created).encode()):
            result = transport.github_request(path, token=token, checkpoint=lambda: events.append("checkpoint"),
                before_send=lambda: events.append("before_send"), write={"operation": "create_issue", "payload": good})
        method, sent_path, sent, headers = next(event for event in events if type(event) is tuple)
        self.assertEqual((method, sent_path, sent), ("POST", path, good))
        self.assertEqual((headers["Authorization"], headers["User-Agent"], headers["Host"]),
                         ("Bearer " + token, "OrganicSEOOps-send-to-issue", "api.github.com"))
        self.assertLess(events.index("before_send"), events.index(next(e for e in events if type(e) is tuple)))
        self.assertEqual(events[-1], "close")
        self.assertEqual(transport.issue_receipt(result, repository=REPO, repository_id=77),
                         {"repository_id": 77, "number": 12, "url": "https://github.com/" + REPO + "/issues/12"})
        for changed in ({"html_url": "https://github.com/other/site/issues/12"}, {"state": "closed"},
                        {"pull_request": {"url": "x"}}, {"number": "12"}, {"number": 0},
                        {"repository_url": "https://api.github.com/repos/other/site"}):
            with self.subTest(changed=changed), self.assertRaisesRegex(RepositoryError, "issue_receipt_unavailable"):
                transport.issue_receipt({**created, **changed}, repository=REPO, repository_id=77)
