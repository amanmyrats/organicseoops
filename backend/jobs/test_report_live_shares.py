import json
from datetime import timedelta
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import Client, RequestFactory, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import AuditEvent, AuditEventType, MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import ProjectReportDocument, ProjectReportLiveShare
from .report_branding import set_report_branding
from .report_documents import create_report_document
from .report_live_shares import create_live_share, series_documents
from .report_logo import set_report_logo
from .site_health import suppress_issue
from .usage import UsageLimitError
from . import test_report_documents as document_fixtures
from .test_report_logo import jpeg, png


@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportLiveShareTests(TransactionTestCase):
    # Helpers borrowed through the module, so the document tests themselves are not collected here.
    setUp_documents = document_fixtures.ReportDocumentTests.setUp  # also clears the shared rate-limit cache
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot
    client_for = document_fixtures.ReportDocumentTests.client_for

    def setUp(self):
        self.setUp_documents()
        self.shares = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/report-live-shares/"

    def member(self, email, role):
        user = self.user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def document(self, key, actor=None, title="Monthly health", template="site_health_overview", count=1,
                 project=None, snapshot=None):
        source = {"kind": "site_health", "source_id": (snapshot or self.snapshot).pk}
        document, _created = create_report_document(project=project or self.project, actor=actor or self.owner,
            request_key=key, template=template, title=title, sources=[source] * count)
        return document

    def body(self, document_id, **changes):
        return {"document_id": document_id, "request_key": "live-link-0001", "intended_recipient": "Reader@Example.invalid",
                "expires_hours": 24, "acknowledge_link_access": True, **changes}

    def issue(self, client, body, path=None):
        return client.post(path or self.shares, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def revoke(self, client, share_id):
        return client.post(f"{self.shares}{share_id}/revoke/", data="{}", content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def test_owner_and_admin_issue_viewer_forbidden_outsider_not_found_and_only_a_digest_is_kept(self):
        mine = self.document("live-doc-0001")
        viewer = self.client_for(self.member("live-viewer@example.com", MembershipRole.VIEWER))
        admin_user = self.member("live-admin@example.com", MembershipRole.ADMIN)
        admin = self.client_for(admin_user)
        stranger = self.user("live-stranger@example.com")
        foreign_project = create_project(organization=create_organization(user=stranger, name="Live stranger org"),
            user=stranger, name="Live stranger project", canonical_origin="https://live-stranger.example.com")
        foreign = self.document("live-doc-0002", actor=stranger, project=foreign_project,
            snapshot=self.health_snapshot(foreign_project, "https://live-stranger.example.com", stranger))
        self.assertEqual(Client().post(self.shares, data=json.dumps(self.body(mine.pk)),
                                       content_type="application/json").status_code, 401)
        self.assertEqual(self.issue(viewer, self.body(mine.pk)).status_code, 403)
        self.assertEqual(viewer.get(self.shares).status_code, 403)
        self.assertEqual(self.issue(self.client_for(stranger), self.body(mine.pk)).status_code, 404)
        owner = self.client_for(self.owner)
        # (the share-create budget is 10/h/user, so only three of the bad bodies go over HTTP)
        for bad in ({"acknowledge_link_access": False}, {"expires_hours": 169}, {"document_id": "1"}):
            self.assertEqual(self.issue(owner, {**self.body(mine.pk), **bad}).status_code, 409, bad)
        # Another project's document, or a project document someone else made, cannot anchor the owner's link.
        self.assertEqual(self.issue(owner, self.body(foreign.pk)).status_code, 403)
        admins = self.document("live-doc-0003", actor=admin_user)
        self.assertEqual(self.issue(owner, self.body(admins.pk)).status_code, 403)
        self.assertEqual(ProjectReportLiveShare.objects.count(), 0)
        issued = self.issue(owner, self.body(mine.pk))
        self.assertEqual(issued.status_code, 201, issued.content)
        token = issued.json()["link_path"].split("/")[-2]
        share = ProjectReportLiveShare.objects.get()
        self.assertEqual((share.intended_recipient, share.series_template, share.series_title, share.series_kinds),
                         ("reader@example.invalid", "site_health_overview", "Monthly health", ["site_health"]))
        self.assertNotIn(token, str(share.__dict__))
        self.assertIn("including ones created later", issued.json()["disclosure"])
        self.assertEqual(AuditEvent.objects.filter(event_type=AuditEventType.REPORT_SHARE_CREATED,
                                                   project=self.project).count(), 1)
        replay = self.issue(owner, self.body(mine.pk))
        self.assertEqual((replay.status_code, replay.json()["share"]["id"], "link_path" in replay.json()),
                         (200, share.pk, False))
        self.assertEqual(self.issue(owner, self.body(mine.pk, intended_recipient="x@example.invalid")).status_code, 409)
        listed = owner.get(self.shares).json()
        self.assertEqual([(row["id"], row["state"]) for row in listed["shares"]], [(share.pk, "active")])
        self.assertEqual(self.issue(admin, self.body(admins.pk, request_key="live-link-0002")).status_code, 201)
        with patch("jobs.report_live_shares.MAX_ACTIVE", 2):
            self.assertEqual(self.issue(owner, self.body(mine.pk, request_key="live-link-0003")).status_code, 409)
        # The model refuses a series that disagrees with its anchor, and only one revocation is ever allowed.
        for changes in ({"series_title": "Other"}, {"series_kinds": ["site_health", "site_health"]},
                        {"series_template": "custom"}, {"creator": admin_user}, {"document": foreign}):
            fields = {"project": self.project, "document": mine, "creator": self.owner, "series_template":
                      mine.template, "series_title": mine.title, "series_kinds": ["site_health"],
                      "request_key": "live-link-0009", "token_digest": "a" * 64,
                      "intended_recipient": "r@example.invalid", "expires_at": timezone.now() + timedelta(hours=1),
                      "disclosure_confirmed_at": timezone.now(), **changes}
            with self.assertRaises(ValidationError, msg=changes):
                ProjectReportLiveShare(**fields).save()
        share.intended_recipient = "other@example.invalid"
        with self.assertRaises(ValidationError):
            share.save()

    def test_link_serves_its_frozen_series_with_a_date_switcher_and_frozen_logos(self):
        set_report_branding(organization=self.organization, actor=self.owner, display_name="Acme",
                            primary_color="#1f3a5f", accent_color="#767676", expected_revision=0)
        set_report_logo(organization=self.organization, actor=self.owner, data=png(), expected_revision=1)
        first = self.document("live-doc-0001")
        owner = self.client_for(self.owner)
        token = self.issue(owner, self.body(first.pk)).json()["link_path"].split("/")[-2]
        link = f"/api/reports/live/{token}/"
        set_report_logo(organization=self.organization, actor=self.owner, data=jpeg(), expected_revision=2)
        later = self.document("live-doc-0002")  # made after the link: joins it
        viewer_user = self.member("live-viewer@example.com", MembershipRole.VIEWER)
        by_viewer = self.document("live-doc-0003", actor=viewer_user)  # same key, another creator: never joins
        other_title = self.document("live-doc-0004", title="Weekly health")
        other_template = self.document("live-doc-0005", template="custom")
        other_kinds = self.document("live-doc-0006", template="custom", count=2)
        stored = {doc.pk: ProjectReportDocument.objects.get(pk=doc.pk).widgets for doc in (first, later)}
        # A later suppression changes fresh widgets, never what the link serves.
        suppress_issue(project=self.project, actor=self.owner, issue_type="raw_title_missing_candidate",
                       url=None, reason="Known and accepted")
        reader = Client()
        newest = reader.get(link)
        self.assertEqual(newest.status_code, 200, newest.content)
        data = newest.json()
        self.assertEqual([row["id"] for row in data["documents"]], [later.pk, first.pk])
        self.assertEqual((data["document"]["id"], data["document"]["widgets"], data["has_more"]),
                         (later.pk, stored[later.pk], False))
        self.assertEqual(data["series"], {"template": "site_health_overview", "title": "Monthly health",
                                          "widget_kinds": ["site_health"]})
        for header, value in (("Cache-Control", "private, no-store"), ("X-Robots-Tag", "noindex, nofollow"),
                              ("Referrer-Policy", "no-referrer")):
            self.assertEqual(newest[header], value)
        self.assertNotIn(b"example.com", newest.content)  # no creator, member or recipient address
        self.assertNotIn(b"example.invalid", newest.content)
        chosen = reader.get(f"{link}?document={first.pk}").json()["document"]
        self.assertEqual((chosen["widgets"], chosen["branding"]), (stored[first.pk], first.branding))
        self.assertEqual(reader.get(chosen["logo_path"]).content, png())
        later_logo = reader.get(data["document"]["logo_path"])
        self.assertEqual((later_logo.content, later_logo["Content-Type"]), (jpeg(), "image/jpeg"))
        for outside in (by_viewer, other_title, other_template, other_kinds):
            self.assertEqual(reader.get(f"{link}?document={outside.pk}").status_code, 404, outside.title)
            self.assertEqual(reader.get(f"{link}documents/{outside.pk}/logo/").status_code, 404)
        for query in ("?document=abc", "?document=", f"?document={first.pk}&x=1", "?other=1"):
            self.assertEqual(reader.get(link + query).status_code, 404, query)
        # The custom series matches its ordered widget kinds exactly (computed in the database).
        custom_token = self.issue(owner, self.body(other_template.pk, request_key="live-link-0002")
                                  ).json()["link_path"].split("/")[-2]
        custom = reader.get(f"/api/reports/live/{custom_token}/").json()
        self.assertEqual([row["id"] for row in custom["documents"]], [other_template.pk])
        self.assertEqual(reader.get(f"/api/reports/live/{custom_token}/?document={other_kinds.pk}").status_code, 404)

    def test_link_stops_on_revoke_expiry_role_or_billing_loss_and_closure(self):
        document = self.document("live-doc-0001")
        owner = self.client_for(self.owner)
        issued = self.issue(owner, self.body(document.pk)).json()
        share_id, link = issued["share"]["id"], issued["link_path"]
        token = link.split("/")[-2]
        reader = Client()
        self.assertEqual(reader.get(link).status_code, 200)
        for bad in (("A" if token[0] != "A" else "B") + token[1:], token[:-1], token + "A"):
            self.assertEqual(reader.get(f"/api/reports/live/{bad}/").status_code, 404)
        share = ProjectReportLiveShare.objects.get(pk=share_id)
        with patch("jobs.report_live_shares.timezone.now", return_value=share.expires_at + timedelta(seconds=1)):
            self.assertEqual(reader.get(link).status_code, 404)
        with patch("jobs.report_live_shares.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(reader.get(link).status_code, 404)
        membership = OrganizationMembership.objects.get(organization=self.organization, user=self.owner)
        membership.role = MembershipRole.VIEWER
        membership.save(update_fields=["role"])
        self.assertEqual(reader.get(link).status_code, 404)
        membership.role = MembershipRole.OWNER
        membership.save(update_fields=["role"])
        self.assertEqual(reader.get(link).status_code, 200)
        # A revocation during the read withholds the answer.
        original = series_documents

        def revoke_mid_read(current):
            ProjectReportLiveShare.objects.filter(pk=current.pk).update(revoked_at=timezone.now())
            return original(current)
        with patch("jobs.report_live_shares.series_documents", side_effect=revoke_mid_read):
            self.assertEqual(reader.get(link).status_code, 404)
        ProjectReportLiveShare.objects.filter(pk=share_id).update(revoked_at=None)
        self.assertEqual(reader.get(link).status_code, 200)
        viewer = self.client_for(self.member("live-viewer@example.com", MembershipRole.VIEWER))
        self.assertEqual(self.revoke(viewer, share_id).status_code, 403)
        self.assertEqual(self.revoke(owner, share_id + 999).status_code, 404)
        revoked = self.revoke(owner, share_id)
        self.assertEqual((revoked.status_code, revoked.json()["share"]["state"]), (200, "revoked"))
        self.assertEqual(reader.get(link).status_code, 404)
        self.assertEqual(self.revoke(owner, share_id).status_code, 200)
        self.assertEqual(AuditEvent.objects.filter(event_type=AuditEventType.REPORT_SHARE_REVOKED,
                                                   project=self.project).count(), 1)
        live = self.issue(owner, self.body(document.pk, request_key="live-link-0002")).json()
        self.assertEqual(reader.get(live["link_path"]).status_code, 200)
        from tenancy.closure import close_organization_locally
        closure_request = RequestFactory().post("/api/organizations/close/")
        closure_request.user = self.owner
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            close_organization_locally(organization=self.organization, actor=self.owner, request=closure_request)
        self.assertIsNotNone(ProjectReportLiveShare.objects.get(pk=live["share"]["id"]).revoked_at)
        self.assertEqual(reader.get(live["link_path"]).status_code, 404)

    def test_live_shares_are_exported_without_their_token_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        document = self.document("live-doc-0001")
        mine, _token = create_live_share(project=self.project, actor=self.owner, document_id=document.pk,
            request_key="live-link-0001", recipient_email="reader@example.invalid", expires_hours=2,
            acknowledge_link_access=True)
        stranger = self.user("live-erasure@example.com")
        other_project = create_project(organization=create_organization(user=stranger, name="Live erasure org"),
            user=stranger, name="Live erasure project", canonical_origin="https://live-erasure.example.com")
        theirs_document = self.document("live-doc-0002", actor=stranger, project=other_project,
            snapshot=self.health_snapshot(other_project, "https://live-erasure.example.com", stranger))
        theirs, _ = create_live_share(project=other_project, actor=stranger, document_id=theirs_document.pk,
            request_key="live-link-0001", recipient_email="reader@example.invalid", expires_hours=2,
            acknowledge_link_access=True)
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReportLiveShare", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertNotIn("token_digest", row)
        self.assertNotIn("request_key", row)
        self.assertEqual((row["document_id"], row["series_kinds"]), (document.pk, ["site_health"]))
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportLiveShare.objects.filter(pk=mine.pk).exists())
        self.assertFalse(ProjectReportDocument.objects.filter(pk=document.pk).exists())
        self.assertTrue(ProjectReportLiveShare.objects.filter(pk=theirs.pk).exists())
        self.assertTrue(ProjectReportDocument.objects.filter(pk=theirs_document.pk).exists())
