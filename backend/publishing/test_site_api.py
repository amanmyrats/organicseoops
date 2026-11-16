import json
from datetime import timedelta
from unittest.mock import patch

from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from jobs import test_content as content_fixtures
from tenancy.customer_inventory import require_complete_ownership_map
from tenancy.models import AuditEvent, MembershipRole, OrganizationMembership, ProjectOriginVerification
from .models import SiteApiAssignment, SiteApiConnector, SiteApiPublication
from .site_api import (assign, execute_publication, prepare, queue_publication, reconcile, recover_publications,
    revoke_assignment, seal, validate_remote, verify_connector)
from .site_api_document import build_document, parse_body
from .site_api_transport import SiteApiError, remote_errors

PASSWORD = "remote-blogger-password-1"
TOKEN = "eyJhbGciOiJIUzI1NiJ9.test-access-token.signature"
BLOGGER = {"id": 5, "email": "blogger@example.com", "role": "blogger", "is_staff": False, "is_superuser": False, "is_active": True}
STRUCTURE = {"version": 2, "languages": [{"value": code, "label": code} for code in ("en", "de", "ru", "tr")]}
ARTICLE = """## Is October a good time to visit Antalya?
October is usually **warm** and calmer than summer. See [our transfer prices](/en/antalya-airport-transfer).

### Sea temperature
- Around 24°C on average
- Check local flags <always>

> Important: historical averages are not a forecast.

## Frequently asked questions
Q: Can you swim in October?
A: Many visitors swim; check [official data](https://www.mgm.gov.tr/).
Q: Does it rain a lot?
A: A few rainy days are normal."""
PACKAGE = {"language": "en", "slugs": {"en": "antalya-in-october", "de": "antalya-im-oktober", "ru": "antalya-v-oktyabre",
    "tr": "ekim-ayinda-antalya"}, "short_description": "Weather and swimming advice.",
    "seo_title": "Antalya in October: Weather and Swimming Guide", "author": "AirportTransferHub.com"}


class FakeApi:
    """Scripted authoring API responses; records what would have been sent."""
    def __init__(self, **responses):
        self.responses = {"token": {"access": TOKEN, "refresh": "r" * 20, "user": BLOGGER}, "structure": STRUCTURE,
            "validate": {"valid": True, "saved": False, "translation_readiness": {"en": {"status": "complete", "missing": []},
                                                                                 "de": {"status": "reserved", "missing": []}}},
            "create": {"id": 42, "admin_url": "/admin/blog-posts/42", "translation_readiness": {"en": {"status": "complete", "missing": []}}},
            "find": {"count": 0, "results": []}, **responses}
        self.sent, self.states_at_send = [], []

    def __call__(self, api_base_url, operation, path, *, token=None, payload=None, checkpoint, before_send=None):
        checkpoint()
        if before_send is not None:
            before_send()
            self.states_at_send.append(SiteApiPublication.objects.values_list("state", flat=True).order_by("-pk").first())
        self.sent.append((operation, path, payload, token))
        value = self.responses[operation]
        if isinstance(value, Exception):
            raise value
        return value


class DocumentTests(SimpleTestCase):
    def test_convention_becomes_escaped_semantic_html_and_faqs(self):
        sections = parse_body(ARTICLE)
        self.assertEqual([(heading, kind) for heading, kind, _ in sections],
                         [("Is October a good time to visit Antalya?", "text"), ("Frequently asked questions", "faq")])
        html = sections[0][2]
        self.assertIn("<strong>warm</strong>", html)
        self.assertIn('<a href="/en/antalya-airport-transfer">our transfer prices</a>', html)
        self.assertIn("<h3>Sea temperature</h3><ul><li>Around 24°C on average</li><li>Check local flags &lt;always&gt;</li></ul>", html)
        self.assertIn("<blockquote><p>Important: historical averages are not a forecast.</p></blockquote>", html)
        faqs = sections[1][2]
        self.assertEqual([faq["translations"][0]["question"] for faq in faqs], ["Can you swim in October?", "Does it rain a lot?"])
        self.assertIn('<a href="https://www.mgm.gov.tr/">official data</a>', faqs[0]["translations"][0]["answer"])

    def test_unsafe_input_stays_text_and_unverified_drafts_are_refused(self):
        html = parse_body("## Links\n[click](javascript:alert(1)) <script>x()</script> [x](http://plain.example.com)")[0][2]
        self.assertNotIn("<a", html)
        self.assertNotIn("<script>", html)
        for body in ("Intro before any heading\n## Heading\ntext", "## Only heading", "AI DRAFT — x\n## H\ntext",
                     "## H\n[UNVERIFIED INTERPRETATION] text", "## FAQ\nQ: no answer", "# H1\ntext"):
            with self.subTest(body=body), self.assertRaises(ValidationError):
                parse_body(body)

    def test_package_requires_distinct_canonical_slugs_for_every_site_language(self):
        revision = type("Revision", (), {"kind": "blog", "title": "Antalya in October", "meta_description": "Plan October.",
                                         "body": ARTICLE})()
        document, _ = build_document(revision, PACKAGE, ["en", "de", "ru", "tr"])
        self.assertEqual(document["translations"][0]["seo_description"], "Plan October.")
        self.assertEqual([row["language"] for row in document["translations"]], ["en", "de", "ru", "tr"])
        self.assertEqual(set(document["translations"][1]), {"language", "slug"})
        self.assertEqual(document["sections"][1]["faqs"][0]["translations"][0]["language"], "en")
        for bad in ({**PACKAGE, "slugs": {**PACKAGE["slugs"], "de": "Antalya Oktober"}},
                    {**PACKAGE, "slugs": {**PACKAGE["slugs"], "de": "antalya-in-october"}},
                    {**PACKAGE, "slugs": {"en": "antalya-in-october"}}, {**PACKAGE, "language": "fr"},
                    {**PACKAGE, "seo_title": " "}, {**PACKAGE, "extra": 1}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                build_document(revision, bad, ["en", "de", "ru", "tr"])

    def test_remote_validation_errors_are_bounded_strings(self):
        errors = remote_errors({"translations": [{"slug": ["Slug exists."]}], "sections": {"0": {"body": ["x" * 999]}}})
        self.assertEqual(errors[0], "translations[0].slug: Slug exists.")
        self.assertLessEqual(len(errors[1]), 400)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}), DEBUG=True,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "site-api-fixtures"}},
    SITE_API_PUBLISHING_ENABLED=True, SITE_API_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class SiteApiPublicationTests(TransactionTestCase):
    setUp_content = content_fixtures.ContentTests.setUp
    record = content_fixtures.ContentTests.record

    def setUp(self):
        self.setUp_content()
        self.origin = self.project.canonical_origin
        ProjectOriginVerification.objects.create(organization=self.project.organization, project=self.project, origin=self.origin,
            challenge_digest="a" * 64, state=ProjectOriginVerification.State.VERIFIED, verified_at=timezone.now())
        self.fields.update(kind="blog", title="Antalya in October", body=ARTICLE, meta_description="Plan an October trip.")
        draft = self.record()
        review = self.record(draft, request_key="content-review-001", state="review")
        self.approved = self.record(review, request_key="content-approved-001", state="approved", reason="Verified exact text.")
        self.staff = get_user_model().objects.create_superuser("site-api-staff@example.com", password="staff-password")
        self.connector = SiteApiConnector.objects.create(name="Airport blog", api_base_url="https://backend.example.net/api/v1",
            site_url=self.origin, login_email="blogger@example.com", encrypted_credentials=seal("blogger@example.com", PASSWORD),
            default_author="Example")
        self.verify()
        self.assignment = assign(connector_id=self.connector.pk, organization_id=self.project.organization_id, actor=self.staff)

    def verify(self, fake=None):
        with patch("publishing.site_api.site_api_request", side_effect=fake or FakeApi()):
            self.connector = verify_connector(connector_id=self.connector.pk, actor=self.staff)
        return self.connector

    def queue(self, key="site-api-publication-1", **changes):
        with patch("publishing.site_api.dispatch"):
            return queue_publication(**{**dict(project=self.project, actor=self.owner, connector_id=self.connector.pk,
                connector_revision=self.connector.revision, revision_id=self.approved.pk, package=PACKAGE,
                request_key=key), **changes})

    def execute(self, publication, fake):
        with patch("publishing.site_api.site_api_request", side_effect=fake):
            return execute_publication(publication.pk)

    def test_verification_refuses_broad_logins_and_unsupported_contracts(self):
        self.assertTrue(self.connector.usable)
        self.assertEqual(self.connector.languages, ["en", "de", "ru", "tr"])
        self.assertNotIn(PASSWORD, self.connector.encrypted_credentials)
        for user, structure, error in (({**BLOGGER, "is_staff": True}, STRUCTURE, "credential_too_broad"),
                                       ({**BLOGGER, "is_superuser": True}, STRUCTURE, "credential_too_broad"),
                                       ({**BLOGGER, "role": "company_admin"}, STRUCTURE, "credential_cannot_author"),
                                       (BLOGGER, {**STRUCTURE, "version": 1}, "unsupported_contract")):
            SiteApiConnector.objects.filter(pk=self.connector.pk).update(revision=self.connector.revision + 1)
            with self.subTest(error=error):
                result = self.verify(FakeApi(token={"access": TOKEN, "user": user}, structure=structure))
                self.assertEqual(result.verification_error, error)
                self.assertFalse(result.usable)
        with self.assertRaises(PermissionDenied):
            verify_connector(connector_id=self.connector.pk, actor=self.owner)

    def test_only_assigned_ready_connectors_serve_a_project(self):
        prepared = prepare(project=self.project, actor=self.owner, connector_id=self.connector.pk,
                           revision_id=self.approved.pk, package=PACKAGE)
        self.assertEqual({check["code"] for check in prepared["checks"] if check["ok"]} >= {"faq_present", "internal_link_present"}, True)
        verification = ProjectOriginVerification.objects.filter(project=self.project)
        verification.update(state=ProjectOriginVerification.State.REVOKED, revoked_at=timezone.now())
        with self.assertRaises(ValidationError):
            self.queue()
        verification.update(state=ProjectOriginVerification.State.VERIFIED, revoked_at=None)
        revoke_assignment(assignment_id=self.assignment.pk, actor=self.staff)
        with self.assertRaises(PermissionDenied):
            self.queue()
        self.assertTrue(AuditEvent.objects.filter(details__kind="site_api_assignment_revoked").exists())
        assign(connector_id=self.connector.pk, organization_id=self.project.organization_id, actor=self.staff)
        self.assertEqual(self.queue().state, "queued")

    def test_revocation_cancels_queued_drafts_and_unverified_changes_block_sending(self):
        publication = self.queue()
        SiteApiConnector.objects.filter(pk=self.connector.pk).update(revision=self.connector.revision + 1)
        fake = FakeApi()
        self.assertFalse(self.execute(publication, fake))
        self.assertEqual(fake.sent, [])
        self.assertEqual(SiteApiPublication.objects.get(pk=publication.pk).error_category, "authority_or_approval_changed")
        SiteApiConnector.objects.filter(pk=self.connector.pk).update(revision=self.connector.revision)
        second = self.record(self.approved, request_key="content-edit-002", state="draft")
        review = self.record(second, request_key="content-review-002", state="review")
        self.approved = self.record(review, request_key="content-approved-002", state="approved", reason="Verified again.")
        queued = self.queue(key="site-api-publication-2")
        revoke_assignment(assignment_id=self.assignment.pk, actor=self.staff)
        self.assertEqual(SiteApiPublication.objects.get(pk=queued.pk).error_category, "assignment_revoked")

    def test_sending_commits_before_the_write_and_records_the_draft_once(self):
        publication = self.queue()
        self.assertEqual(self.queue().pk, publication.pk)
        fake = FakeApi()
        self.assertTrue(self.execute(publication, fake))
        self.assertEqual(fake.states_at_send, ["sending"])
        self.assertEqual([row[0] for row in fake.sent], ["token", "create"])
        self.assertEqual(fake.sent[1][2], publication.document)
        self.assertEqual(fake.sent[1][3], TOKEN)
        self.assertNotIn(PASSWORD, json.dumps(fake.sent[1][2]))
        row = SiteApiPublication.objects.get(pk=publication.pk)
        self.assertEqual((row.state, row.provider_post_id, row.provider_admin_path), ("succeeded", 42, "/admin/blog-posts/42"))
        stored = json.dumps([row.document, row.remote_errors, row.translation_readiness])
        self.assertNotIn(TOKEN, stored)
        with self.assertRaises(ValidationError):
            self.queue(key="site-api-publication-again")

    def test_rejections_fail_and_lost_responses_need_slug_reconciliation(self):
        rejected = self.queue()
        self.execute(rejected, FakeApi(create=SiteApiError("request_rejected", ["translations[0].slug: Slug exists."])))
        rejected.refresh_from_db()
        self.assertEqual((rejected.state, rejected.remote_errors), ("failed", ["translations[0].slug: Slug exists."]))
        lost = self.queue(key="site-api-publication-2")
        self.execute(lost, FakeApi(create=SiteApiError("request_outcome_unknown")))
        lost.refresh_from_db()
        self.assertEqual(lost.state, "outcome_unknown")
        with self.assertRaises(ValidationError):
            self.queue(key="site-api-publication-3")
        with self.assertRaises(ValidationError):
            reconcile(publication_id=lost.pk, actor=self.owner)
        SiteApiPublication.objects.filter(pk=lost.pk).update(sent_at=timezone.now() - timedelta(minutes=5))
        other = {"id": 9, "translations": [{"language": "en", "slug": "antalya-in-october-2"}]}
        mine = {"id": 43, "admin_url": "/admin/blog-posts/43", "translations": [{"language": "en", "slug": "antalya-in-october"}]}
        fake = FakeApi(find={"count": 2, "results": [other, mine]})
        with patch("publishing.site_api.site_api_request", side_effect=fake):
            row = reconcile(publication_id=lost.pk, actor=self.owner)
        self.assertEqual((row.state, row.provider_post_id), ("reconciled_found", 43))
        self.assertIn("search=antalya-in-october", fake.sent[-1][1])

    def test_stale_sending_becomes_unknown_and_remote_validation_reports_errors(self):
        publication = self.queue()
        SiteApiPublication.objects.filter(pk=publication.pk).update(state="sending", sent_at=timezone.now() - timedelta(minutes=10))
        with patch("publishing.site_api.dispatch"):
            self.assertEqual(recover_publications()["unknown"], 1)
        with patch("publishing.site_api.site_api_request", side_effect=FakeApi()):
            ok = validate_remote(project=self.project, actor=self.owner, connector_id=self.connector.pk,
                                 revision_id=self.approved.pk, package=PACKAGE)
        self.assertEqual((ok["valid"], ok["translation_readiness"]["de"]), (True, {"status": "reserved", "missing": 0}))
        with patch("publishing.site_api.site_api_request", side_effect=FakeApi(
                validate=SiteApiError("request_rejected", ["sections[0].body: Not allowed."]))):
            bad = validate_remote(project=self.project, actor=self.owner, connector_id=self.connector.pk,
                                  revision_id=self.approved.pk, package=PACKAGE)
        self.assertEqual((bad["valid"], bad["errors"]), (False, ["sections[0].body: Not allowed."]))

    @override_settings(SITE_API_PUBLISHING_ENABLED=False)
    def test_disabled_platform_refuses_queueing(self):
        with self.assertRaises(ValidationError):
            self.queue()

    def test_ownership_map_classifies_the_new_models(self):
        require_complete_ownership_map()


@override_settings(**SiteApiPublicationTests._overridden_settings)
class SiteApiViewTests(TransactionTestCase):
    setUp_publication = SiteApiPublicationTests.setUp
    setUp_content = SiteApiPublicationTests.setUp_content
    record = SiteApiPublicationTests.record
    verify = SiteApiPublicationTests.verify

    def setUp(self):
        self.setUp_publication()
        self.base = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/site-api/"
        self.viewer = get_user_model().objects.create_user("site-api-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.viewer, role=MembershipRole.VIEWER)
        self.stranger = get_user_model().objects.create_user("site-api-stranger@example.com", password="test-password")

    def client_for(self, user):
        client = Client(enforce_csrf_checks=False); client.force_login(user)
        return client

    def post(self, client, path, body):
        return client.post(self.base + path, data=json.dumps(body), content_type="application/json", secure=True)

    def test_overview_is_scoped_and_never_returns_credentials(self):
        owner = self.client_for(self.owner).get(self.base, secure=True)
        self.assertEqual(owner.status_code, 200)
        text = owner.content.decode()
        self.assertNotIn(PASSWORD, text)
        self.assertNotIn("encrypted", text)
        self.assertNotIn("login_email", text)
        data = owner.json()
        self.assertEqual((data["connectors"][0]["status"], data["approved_revisions"][0]["id"]), ("ready", self.approved.pk))
        self.assertEqual(self.client_for(self.viewer).get(self.base, secure=True).json()["can_approve"], False)
        self.assertIn(self.client_for(self.stranger).get(self.base, secure=True).status_code, {403, 404})
        SiteApiAssignment.objects.update(revoked_at=timezone.now())
        self.assertEqual(self.client_for(self.owner).get(self.base, secure=True).json()["connectors"], [])

    def test_preview_explains_and_only_approvers_queue(self):
        selection = {"connector_id": self.connector.pk, "content_revision_id": self.approved.pk, "package": PACKAGE}
        preview = self.post(self.client_for(self.viewer), "preview/", selection)
        self.assertEqual(preview.status_code, 200, preview.content)
        self.assertEqual(preview.json()["preview"]["document"]["translations"][0]["slug"], "antalya-in-october")
        bad = self.post(self.client_for(self.owner), "preview/", {**selection, "package": {**PACKAGE, "language": "fr"}})
        self.assertEqual(bad.status_code, 409)
        body = {**selection, "connector_revision": self.connector.revision, "request_key": "site-api-view-0001"}
        for user in (self.viewer, self.stranger):
            with self.subTest(user=user.email):
                self.assertIn(self.post(self.client_for(user), "publications/", body).status_code, {403, 404})
                self.assertIn(self.post(self.client_for(user), "validate/", selection).status_code, {403, 404})
        with patch("publishing.site_api.dispatch"):
            response = self.post(self.client_for(self.owner), "publications/", body)
        self.assertEqual(response.status_code, 202, response.content)
        self.assertEqual(response.json()["publication"]["canonical_slug"], "antalya-in-october")
