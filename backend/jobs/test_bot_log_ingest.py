from hashlib import sha256
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, RequestFactory, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import Organization, OrganizationMembership, ProjectOriginVerification
from tenancy.services import create_organization, create_project
from .bot_log_ingest import TOKEN, authenticate, issue_credential
from .models import BotLogIngestCredential

ORIGIN = "https://ingest.example.invalid"


@override_settings(STORAGES=TEST_STORAGES)
class BotLogIngestCredentialTests(TransactionTestCase):
    def setUp(self):
        cache.clear()
        self.owner = self.user("ingest-owner@example.invalid")
        self.org, self.project, self.verification = self.site(self.owner, "Ingest fixture", ORIGIN)
        self.path = f"/api/organizations/{self.org.pk}/projects/{self.project.pk}/bot-log-ingest-credentials/"

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def site(self, owner, name, origin):
        org = create_organization(user=owner, name=name)
        project = create_project(organization=org, user=owner, name=name, canonical_origin=origin)
        verification = ProjectOriginVerification.objects.create(organization=org, project=project, origin=origin,
            challenge_digest="a" * 64, state="verified", verified_at=timezone.now())
        return org, project, verification

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def issue(self, client, **changes):
        body = {"origin": ORIGIN, "source": "cloudflare_logpush", "request_key": "ingest-key-0001", **changes}
        return client.post(self.path, json.dumps(body), content_type="application/json")

    def test_manager_issues_a_token_once_only_its_digest_is_kept_and_roles_and_tenancy_are_enforced(self):
        self.assertEqual(self.issue(Client()).status_code, 401)
        viewer = get_user_model().objects.create_user("ingest-viewer@example.invalid", password="test-password")
        OrganizationMembership.objects.create(organization=self.org, user=viewer, role="viewer")
        viewer_client = self.client_for(viewer)
        self.assertEqual(viewer_client.get(self.path).status_code, 403)
        self.assertEqual(self.issue(viewer_client).status_code, 403)
        stranger = self.user("ingest-stranger@example.invalid")
        self.site(stranger, "Ingest stranger", "https://stranger.example.invalid")
        self.assertEqual(self.issue(self.client_for(stranger)).status_code, 404)
        owner = self.client_for(self.owner)
        # An origin the project has not verified is refused; so are unknown sources and malformed keys.
        self.assertEqual(self.issue(owner, origin="https://unverified.example.invalid").status_code, 403)
        for bad in ({"source": "apache"}, {"request_key": "short"}, {"origin": 7}):
            self.assertEqual(self.issue(owner, **bad).status_code, 409, bad)
        self.assertEqual(BotLogIngestCredential.objects.count(), 0)
        issued = self.issue(owner)
        self.assertEqual(issued.status_code, 201, issued.content)
        token = issued.json()["token"]
        self.assertTrue(TOKEN.fullmatch(token))
        credential = BotLogIngestCredential.objects.get()
        self.assertEqual((credential.origin, credential.source, credential.creator_id), (ORIGIN, "cloudflare_logpush", self.owner.pk))
        self.assertEqual(credential.token_digest, sha256(token.encode()).hexdigest())
        self.assertNotIn(token, json.dumps([getattr(credential, field.attname) for field in credential._meta.concrete_fields], default=str))
        # A replay of the same request never returns the token again; another manager reusing that key is refused.
        replay = self.issue(owner)
        self.assertEqual(replay.status_code, 200)
        self.assertNotIn("token", replay.json())
        self.assertIn("token_unavailable", replay.json())
        admin = self.user("ingest-admin@example.invalid")
        OrganizationMembership.objects.create(organization=self.org, user=admin, role="admin")
        with self.assertRaises(ValidationError):
            issue_credential(project=self.project, actor=admin, origin=ORIGIN, source="cloudflare_logpush",
                             request_key="ingest-key-0001")
        listing = owner.get(self.path)
        self.assertEqual(listing.status_code, 200)
        self.assertEqual([row["state"] for row in listing.json()["credentials"]], ["active"])
        for secret in (token, credential.token_digest, "ingest-key-0001"):
            self.assertNotIn(secret, listing.content.decode())
        with patch("jobs.bot_log_ingest.MAX_ACTIVE", 1):
            self.assertEqual(self.issue(owner, request_key="ingest-key-0002").status_code, 409)
        self.assertEqual(BotLogIngestCredential.objects.count(), 1)

    def test_authenticate_rechecks_creator_and_origin_revocation_is_one_way_and_closure_revokes(self):
        credential, token = issue_credential(project=self.project, actor=self.owner, origin=ORIGIN,
                                             source="cloudflare_logpush", request_key="ingest-key-0001")
        self.assertEqual(authenticate(token).pk, credential.pk)
        for bad in (token[:-1], token + "x", "Bearer " + token, None, "obl1_" + "A" * 43):
            with self.assertRaises(PermissionDenied):
                authenticate(bad)
        # A revoked origin verification or an inactive creator stops the credential without revoking it.
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state="revoked", revoked_at=timezone.now())
        with self.assertRaises(PermissionDenied):
            authenticate(token)
        ProjectOriginVerification.objects.filter(pk=self.verification.pk).update(state="verified", revoked_at=None)
        get_user_model().objects.filter(pk=self.owner.pk).update(is_active=False)
        with self.assertRaises(PermissionDenied):
            authenticate(token)
        get_user_model().objects.filter(pk=self.owner.pk).update(is_active=True)
        self.assertEqual(authenticate(token).pk, credential.pk)
        owner = self.client_for(self.owner)
        viewer = get_user_model().objects.create_user("ingest-viewer@example.invalid", password="test-password")
        OrganizationMembership.objects.create(organization=self.org, user=viewer, role="viewer")
        revoke = f"{self.path}{credential.pk}/revoke/"
        self.assertEqual(self.client_for(viewer).post(revoke, "{}", content_type="application/json").status_code, 403)
        self.assertEqual(owner.post(f"{self.path}{credential.pk + 999}/revoke/", "{}", content_type="application/json").status_code, 404)
        revoked = owner.post(revoke, "{}", content_type="application/json")
        self.assertEqual((revoked.status_code, revoked.json()["credential"]["state"]), (200, "revoked"))
        self.assertEqual(owner.post(revoke, "{}", content_type="application/json").status_code, 200)
        with self.assertRaises(PermissionDenied):
            authenticate(token)
        credential.refresh_from_db()
        self.assertEqual(credential.revoked_by_id, self.owner.pk)
        credential.revoked_at = None
        with self.assertRaises(ValidationError):
            credential.save()
        # Organization closure revokes every remaining credential.
        live, live_token = issue_credential(project=self.project, actor=self.owner, origin=ORIGIN,
                                            source="cloudflare_logpush", request_key="ingest-key-0002")
        from tenancy.closure import close_organization_locally
        closure = RequestFactory().post("/api/organizations/close/")
        closure.user = self.owner
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            close_organization_locally(organization=self.org, actor=self.owner, request=closure)
        self.assertIsNotNone(BotLogIngestCredential.objects.get(pk=live.pk).revoked_at)
        with self.assertRaises(PermissionDenied):
            authenticate(live_token)

    def test_credentials_are_exported_without_token_fields_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        mine, _token = issue_credential(project=self.project, actor=self.owner, origin=ORIGIN,
                                        source="cloudflare_logpush", request_key="ingest-key-0001")
        stranger = self.user("ingest-erasure@example.invalid")
        _org, other_project, _verification = self.site(stranger, "Ingest erasure", "https://erasure.example.invalid")
        theirs, _ = issue_credential(project=other_project, actor=stranger, origin="https://erasure.example.invalid",
                                     source="cloudflare_logpush", request_key="ingest-key-0001")
        exported = project_customer_rows(organization=self.org, actor=self.owner,
            model_label="jobs.BotLogIngestCredential", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertNotIn("token_digest", row)
        self.assertNotIn("request_key", row)
        self.assertEqual((row["origin"], row["source"]), (ORIGIN, "cloudflare_logpush"))
        Organization.objects.filter(pk=self.org.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.org))
        delete_customer_database_records(run=run)
        self.assertFalse(BotLogIngestCredential.objects.filter(pk=mine.pk).exists())
        self.assertTrue(BotLogIngestCredential.objects.filter(pk=theirs.pk).exists())
