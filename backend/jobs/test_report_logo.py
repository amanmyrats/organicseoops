import base64
import json
import struct
import zlib
from hashlib import sha256
from io import BytesIO
from unittest.mock import patch
from zipfile import ZipFile

from django.core.exceptions import ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import OrganizationReportBranding, OrganizationReportLogo, ProjectReportDocument
from .report_branding import set_report_branding
from .report_documents import create_report_document
from .report_logo import MAX_LOGO_BYTES, PNG_SIGNATURE, inspect_logo, set_report_logo
from . import test_report_documents as document_fixtures


def _chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def png(width=2, height=1, extra=b"", shade=0):
    rows = b"".join(b"\x00" + bytes([shade]) * 3 * width for _ in range(height))
    return (PNG_SIGNATURE + _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + _chunk(b"IDAT", zlib.compress(rows)) + extra + _chunk(b"IEND", b""))


def jpeg(width=4, height=3, frame=0xC0, end=b"\xff\xd9"):
    def segment(marker, body):
        return bytes([0xFF, marker]) + struct.pack(">H", len(body) + 2) + body
    return (b"\xff\xd8" + segment(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00")
            + segment(frame, struct.pack(">BHHB", 8, height, width, 1) + b"\x01\x11\x00")
            + segment(0xDA, b"\x01\x01\x00\x00\x3f\x00") + b"\x12\x34" + end)


@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportLogoTests(TransactionTestCase):
    # Helpers borrowed through the module, so the document tests themselves are not collected here.
    setUp_documents = document_fixtures.ReportDocumentTests.setUp  # also clears the shared rate-limit cache
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot
    client_for = document_fixtures.ReportDocumentTests.client_for

    def setUp(self):
        self.setUp_documents()
        self.path = f"/api/organizations/{self.organization.pk}/report-branding/logo/"

    def brand(self, organization=None, actor=None):
        return set_report_branding(organization=organization or self.organization, actor=actor or self.owner,
                                   display_name="Acme", primary_color="#1f3a5f", accent_color="#767676",
                                   expected_revision=0)

    def upload(self, client, data, revision, content_type="image/png", path=None):
        return client.post(f"{path or self.path}?expected_revision={revision}", data=data,
                           content_type=content_type, HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def remove(self, client, revision):
        return client.delete(f"{self.path}?expected_revision={revision}",
                             HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def document(self, key):
        document, _created = create_report_document(
            project=self.project, actor=self.owner, request_key=key, template="site_health_overview",
            title="Monthly health", sources=[{"kind": "site_health", "source_id": self.snapshot.pk}])
        return document

    def test_logo_type_is_decided_by_its_bytes_and_bounded(self):
        self.assertEqual(inspect_logo(png(2, 1)), ("image/png", 2, 1))
        self.assertEqual(inspect_logo(jpeg(4, 3)), ("image/jpeg", 4, 3))
        self.assertEqual(inspect_logo(jpeg(5, 2, frame=0xC2)), ("image/jpeg", 5, 2))  # progressive
        self.assertEqual(inspect_logo(png(2048, 1)), ("image/png", 2048, 1))
        good = png()
        bad = {
            "svg": b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            "gif": b"GIF89a\x01\x00\x01\x00\x00\x00\x00;", "webp": b"RIFF\x1a\x00\x00\x00WEBPVP8 ",
            "empty": b"", "signature only": PNG_SIGNATURE, "truncated png": good[:-6],
            "png trailing data": good + b"<script>", "png bad crc": good[:41] + bytes([good[41] ^ 1]) + good[42:],  # one IDAT data bit flipped
            "png no data": PNG_SIGNATURE + _chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
                           + _chunk(b"IEND", b""),
            "png bad depth": PNG_SIGNATURE + _chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 3, 2, 0, 0, 0))
                             + _chunk(b"IDAT", b"x") + _chunk(b"IEND", b""),
            "png too wide": png(2049, 1), "png zero height": png(1, 0),
            "jpeg no end": jpeg(end=b""), "jpeg lossless": jpeg(frame=0xC3), "jpeg too tall": jpeg(4, 3000),
            "jpeg no frame": b"\xff\xd8\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00\x12\xff\xd9",
            "too large": png(extra=_chunk(b"tEXt", b"x" * MAX_LOGO_BYTES)),
        }
        for name, data in bad.items():
            with self.assertRaises(ValidationError, msg=name):
                inspect_logo(data)
        for wrong_type in (good.decode("latin-1"), bytearray(good), None, memoryview(good)):
            with self.assertRaises(ValidationError):
                inspect_logo(wrong_type)
        # Over HTTP the declared content type and any name are ignored: SVG bytes labelled PNG are refused,
        # PNG bytes labelled octet-stream are stored as PNG, and an oversized body is refused before parsing.
        owner = self.client_for(self.owner)
        self.brand()
        self.assertEqual(self.upload(owner, bad["svg"], 1).status_code, 409)
        self.assertEqual(self.upload(owner, b"x" * (MAX_LOGO_BYTES + 1), 1).status_code, 413)
        self.assertEqual(self.upload(owner, b"", 1).status_code, 409)
        stored = self.upload(owner, good, 1, content_type="application/octet-stream")
        self.assertEqual(stored.status_code, 200, stored.content)
        self.assertEqual(stored.json()["branding"]["logo"]["content_type"], "image/png")
        self.assertFalse(OrganizationReportLogo.objects.exclude(sha256=sha256(good).hexdigest()).exists())
        # The model refuses metadata that disagrees with the bytes, and stored rows are immutable.
        other = jpeg()
        for content_type, width in (("image/png", 4), ("image/jpeg", 5)):
            with self.assertRaises(ValidationError, msg=(content_type, width)):
                OrganizationReportLogo(organization=self.organization, content=other, content_type=content_type,
                                       sha256=sha256(other).hexdigest(), size_bytes=len(other), width=width,
                                       height=3, uploaded_by=self.owner).save()
        with self.assertRaises(ValidationError):
            OrganizationReportLogo.objects.get().save()

    def test_owner_and_admin_upload_viewer_forbidden_outsider_not_found_anonymous_unauthorized(self):
        self.assertEqual(Client().get(self.path).status_code, 401)
        viewer_user = self.user("logo-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        self.assertEqual(viewer.get(self.path).status_code, 404)  # no logo yet
        admin_user = self.user("logo-admin@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=admin_user,
                                              role=MembershipRole.ADMIN)
        admin = self.client_for(admin_user)
        self.assertEqual(self.upload(admin, png(), 1).status_code, 409)  # name and colours come first
        self.brand()
        self.assertEqual(self.upload(viewer, png(), 1).status_code, 403)
        self.assertEqual(self.remove(viewer, 1).status_code, 403)
        outsider = self.client_for(self.user("logo-stranger@example.com"))
        self.assertEqual(self.upload(outsider, png(), 1).status_code, 404)
        self.assertEqual(outsider.get(self.path).status_code, 404)
        for query in ("", "?expected_revision=", "?expected_revision=abc", "?expected_revision=1&x=1",
                      "?expected_revision=2"):  # missing, malformed, extra or stale revision
            response = admin.post(self.path + query, data=png(), content_type="image/png",
                                  HTTP_X_CSRFTOKEN=admin.cookies["csrftoken"].value)
            self.assertEqual(response.status_code, 409, query)
        created = self.upload(admin, png(), 1)
        self.assertEqual(created.status_code, 200, created.content)
        state = created.json()["branding"]
        self.assertEqual((state["revision"], state["display_name"], state["logo"]),
                         (2, "Acme", {"sha256": sha256(png()).hexdigest(), "content_type": "image/png",
                                      "size_bytes": len(png()), "width": 2, "height": 1}))
        served = viewer.get(self.path)
        self.assertEqual((served.status_code, served.content, served["Content-Type"]), (200, png(), "image/png"))
        for header, value in (("X-Content-Type-Options", "nosniff"), ("Cache-Control", "private, no-store"),
                              ("Content-Security-Policy", "default-src 'none'; sandbox")):
            self.assertEqual(served[header], value)
        # Another organization's member never sees this logo, even when their own organization has one.
        stranger = self.user("logo-other@example.com")
        other = create_organization(user=stranger, name="Other logo org")
        self.brand(other, stranger)
        set_report_logo(organization=other, actor=stranger, data=jpeg(), expected_revision=1)
        stranger_client = self.client_for(stranger)
        self.assertEqual(stranger_client.get(self.path).status_code, 404)
        self.assertEqual(stranger_client.get(f"/api/organizations/{other.pk}/report-branding/logo/").content, jpeg())
        removed = self.remove(admin, 2)
        self.assertEqual((removed.status_code, removed.json()["branding"]["logo"],
                          removed.json()["branding"]["revision"]), (200, None, 3))
        self.assertEqual(viewer.get(self.path).status_code, 404)
        self.assertEqual(list(OrganizationReportLogo.objects.values_list("organization_id", flat=True)), [other.pk])

    def test_document_keeps_its_logo_after_replacement_and_removal(self):
        self.brand()
        first, second, third = png(shade=1), jpeg(6, 2), png(shade=3)
        set_report_logo(organization=self.organization, actor=self.owner, data=first, expected_revision=1)
        early = self.document("logo-doc-0001")
        first_row = OrganizationReportLogo.objects.get(sha256=sha256(first).hexdigest())
        self.assertEqual((early.branding_logo_id, early.branding["logo"]["sha256"]),
                         (first_row.pk, first_row.sha256))
        set_report_logo(organization=self.organization, actor=self.owner, data=second, expected_revision=2)
        late = self.document("logo-doc-0002")
        self.assertEqual(self.document("logo-doc-0001").branding_logo_id, first_row.pk)  # replay keeps it
        owner = self.client_for(self.owner)
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/report-documents/"
        self.assertEqual(owner.get(f"{base}{early.pk}/logo/").content, first)
        self.assertEqual(owner.get(f"{base}{late.pk}/logo/").content, second)
        self.assertEqual(owner.get(f"{base}{early.pk}/").json()["document"]["branding"]["logo"]["content_type"],
                         "image/png")
        # A logo that no document uses is pruned when replaced; ones documents use stay.
        set_report_logo(organization=self.organization, actor=self.owner, data=third, expected_revision=3)
        self.assertEqual(owner.delete(
            f"/api/organizations/{self.organization.pk}/report-branding/",
            HTTP_X_CSRFTOKEN=owner.cookies["csrftoken"].value).status_code, 200)
        self.assertEqual(set(OrganizationReportLogo.objects.values_list("sha256", flat=True)),
                         {sha256(first).hexdigest(), sha256(second).hexdigest()})
        self.assertEqual(owner.get(f"{base}{early.pk}/logo/").content, first)
        unbranded = self.document("logo-doc-0003")
        self.assertEqual(owner.get(f"{base}{unbranded.pk}/logo/").status_code, 404)
        # Another project's member gets 404 for this document's logo; anonymous 401.
        stranger = self.user("logo-doc-stranger@example.com")
        create_project(organization=create_organization(user=stranger, name="Logo stranger org"), user=stranger,
                       name="Logo stranger project", canonical_origin="https://logo-stranger.example.com")
        self.assertEqual(self.client_for(stranger).get(f"{base}{early.pk}/logo/").status_code, 404)
        self.assertEqual(Client().get(f"{base}{early.pk}/logo/").status_code, 401)
        # A stored document whose reference disagrees with its logo row, or names another organization's logo,
        # is refused by the model.
        other_org = create_organization(user=stranger, name="Logo foreign org")
        self.brand(other_org, stranger)
        foreign = set_report_logo(organization=other_org, actor=stranger, data=first, expected_revision=1).logo
        second_row = late.branding_logo
        for branding, logo in ((early.branding, second_row), (early.branding, None), (early.branding, foreign),
                               ({**early.branding, "logo": None}, first_row),
                               ({**early.branding, "logo": {**early.branding["logo"], "width": 9}}, first_row),
                               (None, first_row)):
            tampered = ProjectReportDocument(project=self.project, created_by=self.owner,
                request_key="logo-doc-0009", template=early.template, title=early.title, widgets=early.widgets,
                content_sha256=early.content_sha256, size_bytes=early.size_bytes, branding=branding,
                branding_logo=logo)
            with self.assertRaises(ValidationError, msg=(branding, logo)):
                tampered.save()
        # The retention cap counts logos documents still use: a new logo is refused at the cap, while a
        # retained one can be chosen again.
        self.brand()
        with patch("jobs.report_logo.MAX_RETAINED", 2):
            with self.assertRaises(ValidationError):
                set_report_logo(organization=self.organization, actor=self.owner, data=third, expected_revision=1)
            again = set_report_logo(organization=self.organization, actor=self.owner, data=first,
                                    expected_revision=1)
        self.assertEqual((again.logo_id, again.revision), (first_row.pk, 2))

    def test_logo_is_exported_and_erased_with_its_own_organization_only(self):
        from tenancy.customer_export import complete_bounded_customer_archive, project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        self.brand()
        mine = set_report_logo(organization=self.organization, actor=self.owner, data=png(),
                               expected_revision=1).logo
        document = self.document("logo-erase-0001")
        stranger = self.user("logo-erasure@example.com")
        other = create_organization(user=stranger, name="Other erasure logo org")
        self.brand(other, stranger)
        theirs = set_report_logo(organization=other, actor=stranger, data=png(), expected_revision=1).logo
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.OrganizationReportLogo", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        self.assertEqual((base64.b64decode(exported["rows"][0]["content"]), exported["rows"][0]["content_encoding"]),
                         (png(), "base64"))
        with ZipFile(BytesIO(complete_bounded_customer_archive(organization=self.organization,
                                                               actor=self.owner))) as archive:
            rows = json.loads(archive.read("records/jobs/OrganizationReportLogo.json"))
            documents = json.loads(archive.read("records/jobs/ProjectReportDocument.json"))
        self.assertEqual([(row["id"], base64.b64decode(row["content"])) for row in rows], [(mine.pk, png())])
        self.assertEqual([row["branding_logo_id"] for row in documents], [mine.pk])
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportDocument.objects.filter(pk=document.pk).exists())
        self.assertFalse(OrganizationReportLogo.objects.filter(pk=mine.pk).exists())
        self.assertFalse(OrganizationReportBranding.objects.filter(organization=self.organization).exists())
        self.assertEqual(bytes(OrganizationReportLogo.objects.get(pk=theirs.pk).content), png())
