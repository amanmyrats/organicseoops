import json
from datetime import timedelta
from io import BytesIO
from unittest.mock import patch
from zipfile import ZipFile

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from jobs.models import JobRun
from tenancy.models import (DomainAlias, MembershipRole, Organization, OrganizationMembership, OrganizationTrial,
                            Project, ProjectOriginVerification)
from tenancy.services import create_organization, create_project

from .google_tokens import GoogleTokenError, GoogleTokens
from .gsc_bulk_import import (classify_import_candidates, import_properties, list_import_candidates,
                              validate_import_selection)
from .models import GoogleOAuthGrant, IntegrationConnection, SearchConsoleOwnershipEvidence
from .search_console_transport import SearchConsoleTransportError


HOST = "callback.example.com"
SITES = {"siteEntry": [
    {"siteUrl": "https://new-one.example/", "permissionLevel": "siteOwner"},
    {"siteUrl": "https://new-one.example/", "permissionLevel": "siteFullUser"},
    {"siteUrl": "https://owned.example/", "permissionLevel": "siteOwner"},
    {"siteUrl": "https://sister.example/", "permissionLevel": "siteOwner"},
    {"siteUrl": "https://shared.example/", "permissionLevel": "siteFullUser"},
    {"siteUrl": "https://pending.example/", "permissionLevel": "siteUnverifiedUser"},
    {"siteUrl": "sc-domain:brand.example", "permissionLevel": "siteOwner"},
    {"siteUrl": "sc-domain:partner.example", "permissionLevel": "siteFullUser"},
    {"siteUrl": "https://blog.example/news/", "permissionLevel": "siteOwner"},
]}


class ClassifyImportCandidatesTests(SimpleTestCase):
    def test_states_duplicates_and_bounds(self):
        result = classify_import_candidates(SITES, {"https://owned.example", "https://sister.example"})
        states = {item["site_url"]: item["state"] for item in result["properties"]}
        self.assertEqual(states, {
            "https://new-one.example/": "importable",
            "https://owned.example/": "already_configured",
            "https://sister.example/": "already_configured",
            "https://shared.example/": "not_site_owner",
            "https://pending.example/": "unverified_or_unknown_permission",
            "sc-domain:brand.example": "domain_property",
            "sc-domain:partner.example": "not_site_owner",
            "https://blog.example/news/": "path_prefix_or_invalid",
        })
        new_one = next(item for item in result["properties"] if item["site_url"] == "https://new-one.example/")
        self.assertEqual((new_one["origin"], new_one["permission_level"]), ("https://new-one.example", "siteOwner"))
        domain = next(item for item in result["properties"] if item["site_url"] == "sc-domain:brand.example")
        self.assertEqual((domain["kind"], domain["domain"], domain["origin"]), ("domain", "brand.example", None))
        self.assertEqual(result["duplicates_merged"], 1)
        self.assertEqual(result["counts"], {"importable": 1, "already_configured": 2, "not_site_owner": 2,
                                            "unverified_or_unknown_permission": 1, "domain_property": 1,
                                            "path_prefix_or_invalid": 1})
        self.assertEqual(classify_import_candidates({}, set())["properties"], [])
        for invalid in ([], {"siteEntry": "x"}, {"siteEntry": [{"siteUrl": 1, "permissionLevel": "siteOwner"}]},
                        {"siteEntry": [{"siteUrl": "https://a.example/", "permissionLevel": "siteOwner"}] * 501}):
            with self.assertRaises(ValidationError):
                classify_import_candidates(invalid, set())


FIXTURE_SETTINGS = override_settings(
    GOOGLE_OAUTH_CLIENT_ID="fixture-client-id", GOOGLE_OAUTH_CLIENT_SECRET="fixture-client-secret",
    GOOGLE_OAUTH_REDIRECT_URI=f"https://{HOST}/api/integrations/google-search-console/oauth/callback/",
    GOOGLE_OAUTH_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),),
    FRONTEND_ORIGIN=f"https://{HOST}", ALLOWED_HOSTS=[HOST], SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "gsc-import-fixtures"}},
)


class GrantFixture:
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_user("gsc-import-owner@example.com", password="test-password")
        self.admin = users.create_user("gsc-import-admin@example.com", password="test-password")
        self.viewer = users.create_user("gsc-import-viewer@example.com", password="test-password")
        self.outsider = users.create_user("gsc-import-outsider@example.com", password="test-password")
        for user in (self.owner, self.admin, self.viewer, self.outsider):
            EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="GSC import")
        OrganizationMembership.objects.create(organization=self.organization, user=self.admin, role=MembershipRole.ADMIN)
        OrganizationMembership.objects.create(organization=self.organization, user=self.viewer, role=MembershipRole.VIEWER)
        self.project = create_project(organization=self.organization, user=self.owner, name="Owned",
                                      canonical_origin="https://owned.example")
        # Fixture beyond the one-project trial: another project of the same organization.
        sister = Project.objects.create(organization=self.organization, name="Sister",
                                        canonical_origin="https://other.example")
        DomainAlias.objects.create(organization=self.organization, project=sister, origin="https://sister.example")
        self.grant = GoogleOAuthGrant.objects.create(
            organization=self.organization, project=self.project, actor=self.owner,
            scope="https://www.googleapis.com/auth/webmasters.readonly", verified_at=timezone.now(),
            encrypted_refresh_token="v1:fixture-only", state=GoogleOAuthGrant.State.ACTIVE,
            selected_property_id="https://owned.example", selected_site_url="https://owned.example/",
        )
        foreign_org = create_organization(user=self.outsider, name="Foreign")
        self.foreign_project = create_project(organization=foreign_org, user=self.outsider, name="Foreign",
                                              canonical_origin="https://foreign.example")
        self.url = (f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}"
                    f"/search-console/oauth/grants/{self.grant.pk}/import-candidates/")
        self.calls = []

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        self.assertEqual(client.get("/_allauth/browser/v1/auth/session", secure=True, HTTP_HOST=HOST).status_code, 200)
        return client


@FIXTURE_SETTINGS
class GscImportCandidatesApiTests(GrantFixture, TestCase):
    def get(self, user, url=None, *, refresh=None):
        def fake_refresh(**_params):
            self.calls.append("refresh")
            if refresh is not None:
                raise refresh
            return GoogleTokens("ACCESS_SECRET", "ROTATED_SECRET", timezone.now() + timedelta(hours=1))

        def fake_sites(*, access_token):
            self.calls.append(("sites", access_token))
            return SITES

        def wrapped(**kwargs):
            return list_import_candidates(**kwargs, refresh=fake_refresh, list_sites=fake_sites)

        client = self.client_for(user)
        with patch("integrations.oauth_views.list_import_candidates", side_effect=wrapped):
            return client.post(url or self.url, data="{}", content_type="application/json", secure=True,
                               HTTP_HOST=HOST, HTTP_REFERER=f"https://{HOST}/",
                               HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def test_actor_lists_candidates_without_token_or_writes(self):
        projects, revision = Project.objects.count(), self.grant.revision
        owner = self.client_for(self.owner)
        self.assertEqual(owner.get(self.url, secure=True, HTTP_HOST=HOST).status_code, 405)
        self.assertEqual(owner.post(self.url, data="{}", content_type="application/json", secure=True,
                                    HTTP_HOST=HOST, HTTP_REFERER=f"https://{HOST}/").status_code, 403)
        result = self.get(self.owner)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertIn("no-store", result["Cache-Control"])
        body = result.json()
        self.assertEqual(body["method"], "gsc-bulk-import-candidates-v1")
        self.assertEqual((body["project_id"], body["grant_id"], body["live_verified"]),
                         (self.project.pk, self.grant.pk, False))
        self.assertEqual(body["listing_evidence"], "sites_list_only_rechecked_on_import")
        self.assertEqual(body["counts"]["importable"], 1)
        self.assertEqual(body["counts"]["already_configured"], 2)
        self.assertEqual(body["counts"]["not_site_owner"], 2)
        self.assertEqual(self.calls, ["refresh", ("sites", "ACCESS_SECRET")])
        text = result.content.decode()
        for secret in ("ACCESS_SECRET", "ROTATED_SECRET", "fixture-only", "Sister", "other.example"):
            self.assertNotIn(secret, text)
        self.grant.refresh_from_db()
        self.assertEqual((Project.objects.count(), self.grant.revision, self.grant.encrypted_refresh_token),
                         (projects, revision, "v1:fixture-only"))

    def test_non_actor_viewer_outsider_and_foreign_project_are_denied(self):
        self.assertEqual(self.get(self.admin).status_code, 403)
        self.assertEqual(self.get(self.viewer).status_code, 403)
        self.assertEqual(self.get(self.outsider).status_code, 404)
        foreign = (f"/api/organizations/{self.foreign_project.organization_id}/projects/{self.foreign_project.pk}"
                   f"/search-console/oauth/grants/{self.grant.pk}/import-candidates/")
        self.assertEqual(self.get(self.outsider, foreign).status_code, 404)
        self.assertEqual(self.get(self.owner, foreign).status_code, 404)
        self.assertEqual(self.calls, [])

    def test_rejected_refresh_requires_reconnect(self):
        result = self.get(self.owner, refresh=GoogleTokenError("authorization_rejected"))
        self.assertEqual(result.status_code, 409)
        self.assertEqual(result.json()["errors"][0]["code"], "reconnect_required")
        self.grant.refresh_from_db()
        self.assertEqual(self.grant.state, GoogleOAuthGrant.State.RECONNECT_REQUIRED)
        again = self.get(self.owner)
        self.assertEqual((again.status_code, again.json()["errors"][0]["code"]), (409, "grant_not_active"))
        self.assertEqual(self.calls, ["refresh"])


OWNER_SITES = {"https://new-one.example/": "siteOwner", "sc-domain:brand.example": "siteOwner",
               "https://shared.example/": "siteFullUser", "https://owned.example/": "siteOwner"}
NEW_ONE = {"site_url": "https://new-one.example/"}
BRAND_SHOP = {"site_url": "sc-domain:brand.example", "origin": "https://shop.brand.example"}


class ImportFixture(GrantFixture):
    def setUp(self):
        super().setUp()
        self.import_url = self.url.replace("/import-candidates/", "/import/")
        self.set_project_limit(4)

    def set_project_limit(self, limit):
        # The trial policy requires the row to match the offer constant, so both move; capacity code stays real.
        OrganizationTrial.objects.filter(organization=self.organization).update(project_limit=limit)
        patcher = patch("tenancy.services.TRIAL_PROJECT_LIMIT", limit)
        patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, user, properties, url=None, *, fail=None):
        def fake_refresh(**_params):
            self.calls.append("refresh")
            return GoogleTokens("ACCESS_SECRET", "ROTATED_SECRET", timezone.now() + timedelta(hours=1))

        def fake_site(*, site_url, access_token, timeout):
            self.calls.append(("site", site_url, access_token, timeout))
            if fail and site_url in fail:
                raise fail[site_url]
            return {"siteUrl": site_url, "permissionLevel": OWNER_SITES[site_url]}

        def wrapped(**kwargs):
            return import_properties(**kwargs, refresh=fake_refresh, verify_site=fake_site)

        client = self.client_for(user)
        with patch("integrations.oauth_views.import_properties", side_effect=wrapped):
            return client.post(url or self.import_url, data=json.dumps({"properties": properties}),
                               content_type="application/json", secure=True, HTTP_HOST=HOST,
                               HTTP_REFERER=f"https://{HOST}/", HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def assert_nothing_imported(self, projects):
        self.assertEqual(Project.objects.count(), projects)
        self.assertFalse(SearchConsoleOwnershipEvidence.objects.exists())


@FIXTURE_SETTINGS
class GscImportApiTests(ImportFixture, TestCase):
    def test_imports_two_properties_with_owner_evidence_only(self):
        projects, revision = Project.objects.count(), self.grant.revision
        result = self.post(self.owner, [NEW_ONE, BRAND_SHOP])
        self.assertEqual(result.status_code, 201, result.content)
        self.assertIn("no-store", result["Cache-Control"])
        body = result.json()
        self.assertEqual((body["method"], body["project_id"], body["grant_id"], body["live_verified"]),
                         ("gsc-bulk-import-v1", self.project.pk, self.grant.pk, False))
        self.assertEqual([(row["canonical_origin"], row["site_url"], row["property_kind"], row["name"])
                          for row in body["imported"]],
                         [("https://new-one.example", "https://new-one.example/", "url_prefix", "new-one.example"),
                          ("https://shop.brand.example", "sc-domain:brand.example", "domain", "shop.brand.example")])
        self.assertEqual(self.calls, ["refresh", ("site", "https://new-one.example/", "ACCESS_SECRET", 5),
                                      ("site", "sc-domain:brand.example", "ACCESS_SECRET", 5)])
        for secret in ("ACCESS_SECRET", "ROTATED_SECRET", "fixture-only"):
            self.assertNotIn(secret, result.content.decode())
        created = Project.objects.filter(pk__in=[row["project_id"] for row in body["imported"]])
        self.assertEqual(Project.objects.count(), projects + 2)
        self.assertEqual({project.organization_id for project in created}, {self.organization.pk})
        evidence = {row.origin: row for row in SearchConsoleOwnershipEvidence.objects.all()}
        self.assertEqual(set(evidence), {"https://new-one.example", "https://shop.brand.example"})
        shop = evidence["https://shop.brand.example"]
        self.assertEqual((shop.project.canonical_origin, shop.site_url, shop.property_kind, shop.permission_level,
                          shop.source_grant_id, shop.actor_id),
                         ("https://shop.brand.example", "sc-domain:brand.example", "domain", "siteOwner",
                          self.grant.pk, self.owner.pk))
        # D466/D103: evidence only, never origin verification, credentials, connections or jobs.
        self.assertFalse(ProjectOriginVerification.objects.filter(project__in=created).exists())
        self.assertFalse(GoogleOAuthGrant.objects.filter(project__in=created).exists())
        self.assertFalse(IntegrationConnection.objects.filter(project__in=created).exists())
        self.assertFalse(JobRun.objects.filter(project__in=created).exists())
        self.grant.refresh_from_db()
        self.assertEqual((self.grant.state, self.grant.revision, self.grant.encrypted_refresh_token),
                         (GoogleOAuthGrant.State.ACTIVE, revision, "v1:fixture-only"))
        with self.assertRaises(ValidationError):
            shop.save()
        again = self.post(self.owner, [NEW_ONE])
        self.assertEqual((again.status_code, again.json()["errors"][0]["code"]), (409, "origin_configured"))

    def test_all_or_nothing_on_capacity_and_failed_recheck(self):
        projects = Project.objects.count()
        in_organization = Project.objects.filter(organization=self.organization).count()
        self.set_project_limit(in_organization + 1)
        capacity = self.post(self.owner, [NEW_ONE, BRAND_SHOP])
        self.assertEqual((capacity.status_code, capacity.json()["errors"][0]["code"]), (409, "project_limit"))
        self.assert_nothing_imported(projects)
        self.set_project_limit(in_organization + 2)
        self.calls.clear()
        failed = self.post(self.owner, [NEW_ONE, BRAND_SHOP], fail={
            "sc-domain:brand.example": SearchConsoleTransportError("authorization_unavailable")})
        self.assertEqual((failed.status_code, failed.json()["errors"][0]["code"]), (409, "recheck_failed"))
        self.assertEqual(len(self.calls), 3)
        self.assert_nothing_imported(projects)
        # A property-level refusal never moves the source grant to reconnect_required.
        self.grant.refresh_from_db()
        self.assertEqual(self.grant.state, GoogleOAuthGrant.State.ACTIVE)
        down = self.post(self.owner, [NEW_ONE], fail={"https://new-one.example/": SearchConsoleTransportError(
            "provider_unavailable", retryable=True)})
        self.assertEqual((down.status_code, down.json()["errors"][0]["code"]), (503, "provider_unavailable"))
        self.assert_nothing_imported(projects)

    def test_non_owner_outside_domain_and_invalid_selections_are_refused(self):
        projects = Project.objects.count()
        shared = self.post(self.owner, [NEW_ONE, {"site_url": "https://shared.example/"}])
        self.assertEqual((shared.status_code, shared.json()["errors"][0]["code"]), (409, "not_site_owner"))
        self.assert_nothing_imported(projects)
        self.calls.clear()
        for properties, code in (
            ([{"site_url": "sc-domain:brand.example", "origin": "https://brand.example.evil.test"}], "origin_outside_domain"),
            ([{"site_url": "sc-domain:brand.example", "origin": "https://notbrand.example"}], "origin_outside_domain"),
            ([{"site_url": "sc-domain:brand.example"}], "origin_required"),
            ([NEW_ONE, {"site_url": "https://new-one.example/"}], "duplicate_origin"),
            ([{"site_url": "https://blog.example/news/"}], "path_prefix_or_invalid"),
            ([{"site_url": "https://new-one.example/", "origin": "https://other.example"}], "invalid_selection"),
            ([], "invalid_selection"),
            ([NEW_ONE] * 21, "invalid_selection"),
        ):
            refused = self.post(self.owner, properties)
            self.assertEqual((refused.status_code, refused.json()["errors"][0]["code"]), (400, code), properties)
        configured = self.post(self.owner, [{"site_url": "https://owned.example/"}])
        self.assertEqual((configured.status_code, configured.json()["errors"][0]["code"]), (409, "origin_configured"))
        self.assertEqual(self.calls, [])
        self.assert_nothing_imported(projects)
        apex = validate_import_selection([{"site_url": "sc-domain:brand.example", "origin": "http://brand.example"}])
        self.assertEqual(apex, [("sc-domain:brand.example", "http://brand.example", "domain")])

    def test_role_and_tenant_isolation(self):
        projects = Project.objects.count()
        self.assertEqual(self.post(self.admin, [NEW_ONE]).status_code, 403)
        self.assertEqual(self.post(self.viewer, [NEW_ONE]).status_code, 403)
        self.assertEqual(self.post(self.outsider, [NEW_ONE]).status_code, 404)
        foreign = (f"/api/organizations/{self.foreign_project.organization_id}/projects/{self.foreign_project.pk}"
                   f"/search-console/oauth/grants/{self.grant.pk}/import/")
        self.assertEqual(self.post(self.outsider, [NEW_ONE], foreign).status_code, 404)
        self.assertEqual(self.post(self.owner, [NEW_ONE], foreign).status_code, 404)
        self.assertEqual(self.calls, [])
        self.assert_nothing_imported(projects)


@FIXTURE_SETTINGS
class GscImportDeletionTests(ImportFixture, TransactionTestCase):
    def test_export_and_deletion_with_the_organization_keep_foreign_evidence(self):
        from tenancy.customer_export import complete_bounded_customer_archive
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        self.assertEqual(self.post(self.owner, [NEW_ONE]).status_code, 201)
        row = SearchConsoleOwnershipEvidence.objects.get()
        foreign = SearchConsoleOwnershipEvidence(
            project=self.foreign_project, origin="https://foreign.example", site_url="https://foreign.example/",
            property_kind="url_prefix", permission_level="siteOwner", source_grant_id=999, actor=self.outsider,
            observed_at=timezone.now())
        foreign.save()
        archive = complete_bounded_customer_archive(organization=self.organization, actor=self.owner)
        with ZipFile(BytesIO(archive)) as zipped:
            records = json.loads(zipped.read("records/integrations/SearchConsoleOwnershipEvidence.json"))
        self.assertEqual([(record["id"], record["origin"], record["permission_level"]) for record in records],
                         [(row.pk, "https://new-one.example", "siteOwner")])
        now = timezone.now()
        GoogleOAuthGrant.objects.filter(pk=self.grant.pk).update(
            state=GoogleOAuthGrant.State.REVOKED, revoked_at=now, encrypted_refresh_token="")
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=now)
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(SearchConsoleOwnershipEvidence.objects.filter(pk=row.pk).exists())
        self.assertTrue(SearchConsoleOwnershipEvidence.objects.filter(pk=foreign.pk).exists())
