import hashlib
import json

from django.core.exceptions import ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import OrganizationReportBranding, ProjectReportDocument
from .report_branding import (BRANDING_METHOD, clean_color, clean_name, contrast_ratio, set_report_branding)
from .report_documents import _encode, create_report_document
from . import test_report_documents as document_fixtures


@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportBrandingTests(TransactionTestCase):
    # Helpers borrowed through the module, so the document tests themselves are not collected here.
    setUp_documents = document_fixtures.ReportDocumentTests.setUp  # also clears the shared rate-limit cache
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot
    client_for = document_fixtures.ReportDocumentTests.client_for

    def setUp(self):
        self.setUp_documents()
        self.path = f"/api/organizations/{self.organization.pk}/report-branding/"

    def send(self, client, body, method="post"):
        data = body if type(body) is str else json.dumps(body)
        return getattr(client, method)(self.path, data=data, content_type="application/json",
                                       HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def body(self, **changes):
        return {"display_name": "Güneş Ajans", "primary_color": "#1F3A5F", "accent_color": "#767676",
                "expected_revision": 0, **changes}

    def member(self, email, role):
        user = self.user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def document(self, key, project=None, actor=None, snapshot=None):
        document, _created = create_report_document(
            project=project or self.project, actor=actor or self.owner, request_key=key,
            template="site_health_overview", title="Monthly health",
            sources=[{"kind": "site_health", "source_id": (snapshot or self.snapshot).pk}])
        return document

    def test_contrast_name_and_colour_rules(self):
        self.assertAlmostEqual(contrast_ratio("#000000", "#ffffff"), 21.0)
        self.assertEqual(clean_color("#767676"), "#767676")  # 4.54:1 against white, the AA boundary
        self.assertEqual(clean_color("#1F3A5F"), "#1f3a5f")  # stored lowercase
        for bad in ("#777777", "#ffffff", "#ffcc00", "#fff", "767676", "#76767g", " #767676", "", None, True, 7,
                    ["#767676"], {"color": "#767676"}):
            with self.assertRaises(ValidationError, msg=bad):
                clean_color(bad)
        self.assertEqual(clean_name("Güneş Ajans"), "Güneş Ajans")
        for bad in ("", " padded", "padded ", "x" * 81, "tab\there", "line break", "bidi‮emaN",
                    "zero​width", None, False, ["Acme"], {"name": "Acme"}):
            with self.assertRaises(ValidationError, msg=bad):
                clean_name(bad)

    def test_owner_and_admin_edit_viewer_forbidden_outsider_not_found_anonymous_unauthorized(self):
        self.assertEqual(Client().get(self.path).status_code, 401)
        viewer = self.client_for(self.member("branding-viewer@example.com", MembershipRole.VIEWER))
        state = viewer.get(self.path)
        self.assertEqual(state.status_code, 200)
        self.assertIn("no-store", state["Cache-Control"])
        self.assertEqual((state.json()["branding"], state.json()["can_edit"]), (None, False))
        self.assertEqual(self.send(viewer, self.body()).status_code, 403)
        self.assertEqual(self.send(viewer, "", method="delete").status_code, 403)
        outsider = self.client_for(self.user("branding-stranger@example.com"))
        self.assertEqual(outsider.get(self.path).status_code, 404)
        self.assertEqual(self.send(outsider, self.body()).status_code, 404)
        admin = self.client_for(self.member("branding-admin@example.com", MembershipRole.ADMIN))
        created = self.send(admin, self.body())
        self.assertEqual(created.status_code, 200, created.content)
        branding = created.json()["branding"]
        self.assertEqual((branding["display_name"], branding["primary_color"], branding["accent_color"],
                          branding["revision"], branding["updated_by"], branding["logo"]),
                         ("Güneş Ajans", "#1f3a5f", "#767676", 1, "you", None))
        self.assertEqual(created.json()["method"], BRANDING_METHOD)
        # Bad values, types, fields or a stale revision are a 409, never a 500, and change nothing.
        bad = [self.body(display_name=["Acme"], expected_revision=1), self.body(primary_color={"c": 1}, expected_revision=1),
               self.body(accent_color="#777777", expected_revision=1),
               self.body(expected_revision=True), self.body(expected_revision="1"), self.body(expected_revision=0),
               {**self.body(expected_revision=1), "logo": None}, "not json", "[]"]
        for body in bad:
            self.assertEqual(self.send(admin, body).status_code, 409, body)
        owner = self.client_for(self.owner)
        edited = self.send(owner, self.body(display_name="Acme", expected_revision=1))
        self.assertEqual((edited.status_code, edited.json()["branding"]["revision"]), (200, 2))
        self.assertEqual(admin.get(self.path).json()["branding"]["updated_by"], "another_member")
        self.assertEqual(self.send(owner, "", method="delete").json()["branding"], None)
        self.assertFalse(OrganizationReportBranding.objects.exists())

    def test_documents_freeze_branding_at_creation_and_never_change(self):
        plain = self.document("branding-doc-0001")
        self.assertIsNone(plain.branding)  # no branding: the stored shape and digest are as before C10.2b1
        self.assertEqual(plain.content_sha256, hashlib.sha256(_encode(plain.widgets)).hexdigest())
        set_report_branding(organization=self.organization, actor=self.owner, display_name="Acme",
                            primary_color="#1f3a5f", accent_color="#767676", expected_revision=0)
        branded = self.document("branding-doc-0002")
        frozen = {"method": BRANDING_METHOD, "display_name": "Acme", "primary_color": "#1f3a5f",
                  "accent_color": "#767676", "logo": None}
        self.assertEqual(branded.branding, frozen)
        self.assertEqual(branded.content_sha256, hashlib.sha256(_encode(branded.widgets)).hexdigest())
        set_report_branding(organization=self.organization, actor=self.owner, display_name="Renamed",
                            primary_color="#000000", accent_color="#000000", expected_revision=1)
        self.assertEqual(self.document("branding-doc-0002").branding, frozen)  # a replay returns the issued copy
        self.assertEqual(ProjectReportDocument.objects.get(pk=branded.pk).branding, frozen)
        owner = self.client_for(self.owner)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/report-documents/"
        detail = owner.get(f"{base}{branded.pk}/").json()["document"]
        self.assertEqual((detail["branding"], detail["branded"]), (frozen, True))
        self.assertEqual(owner.get(f"{base}{plain.pk}/").json()["document"]["branding"], None)
        self.assertEqual(self.document("branding-doc-0003").branding["display_name"], "Renamed")
        owner_state = self.send(owner, "", method="delete")
        self.assertEqual(owner_state.status_code, 200)
        self.assertIsNone(self.document("branding-doc-0004").branding)
        self.assertEqual(ProjectReportDocument.objects.get(pk=branded.pk).branding, frozen)
        # Another organization's document never carries this organization's branding.
        set_report_branding(organization=self.organization, actor=self.owner, display_name="Acme",
                            primary_color="#1f3a5f", accent_color="#767676", expected_revision=0)
        stranger = self.user("branding-other@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other branding org"),
                               user=stranger, name="Other branding project",
                               canonical_origin="https://other-branding.example.com")
        foreign = self.health_snapshot(other, "https://other-branding.example.com", stranger)
        self.assertIsNone(self.document("branding-doc-0005", project=other, actor=stranger, snapshot=foreign).branding)
        # A stored branding of the wrong shape or with a low-contrast colour is refused by the model.
        for bad in ({**frozen, "logo": "x"}, {**frozen, "accent_color": "#777777"}, {**frozen, "method": "v0"},
                    {**frozen, "primary_color": "#1F3A5F"}, {"display_name": "Acme"}, ["Acme"]):
            tampered = ProjectReportDocument(project=self.project, created_by=self.owner, request_key="branding-doc-0009",
                template=branded.template, title=branded.title, widgets=branded.widgets,
                content_sha256=branded.content_sha256, size_bytes=branded.size_bytes, branding=bad)
            with self.assertRaises(ValidationError, msg=bad):
                tampered.save()

    def test_branding_is_exported_and_erased_with_its_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        mine = set_report_branding(organization=self.organization, actor=self.owner, display_name="Acme",
                                   primary_color="#1f3a5f", accent_color="#767676", expected_revision=0)
        stranger = self.user("branding-erasure@example.com")
        other_org = create_organization(user=stranger, name="Other erasure branding org")
        theirs = set_report_branding(organization=other_org, actor=stranger, display_name="Other",
                                     primary_color="#000000", accent_color="#000000", expected_revision=0)
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.OrganizationReportBranding", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        self.assertEqual(exported["rows"][0]["display_name"], "Acme")
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(OrganizationReportBranding.objects.filter(pk=mine.pk).exists())
        self.assertTrue(OrganizationReportBranding.objects.filter(pk=theirs.pk).exists())
