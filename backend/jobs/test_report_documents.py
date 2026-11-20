import hashlib
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import CrawlPageSnapshot, CrawlRun, JobRun, JobStatus, ProjectReportDocument
from .report_documents import MAX_WIDGETS, TEMPLATES, create_report_document
from .report_widgets import build_widget
from .site_health import build_site_health_snapshot, suppress_issue


@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportDocumentTests(TransactionTestCase):
    def setUp(self):
        cache.clear()  # the report_export write budget (5/h/user, 20/h/ip) must not leak between tests or runs
        dispatch = patch("jobs.tasks.execute_job_task.apply_async", return_value=None)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = self.user("documents-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Documents org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Documents project",
                                      canonical_origin="https://documents.example.com")
        self.snapshot = self.health_snapshot(self.project, "https://documents.example.com", self.owner)
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/report-documents/"

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def health_snapshot(self, project, origin, actor):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor,
            handler="crawl_site", input_snapshot={"seeds": [origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        job.status = JobStatus.RUNNING
        job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=0, pages_observed=0, discovery={})
        for path, fields in (("/", {"title": "A descriptive page title", "meta_description": "d" * 80}),
                             ("/untitled", {"meta_description": "d" * 80})):
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=origin + path,
                final_url=origin + path, status_code=200,
                content_hash=hashlib.sha256(path.encode()).hexdigest(), **fields)
        run.pages_attempted = run.pages_observed = 2
        run.completed_at = timezone.now()
        run.save(update_fields=["pages_attempted", "pages_observed", "completed_at"])
        job.status = JobStatus.SUCCEEDED
        job.save(update_fields=["status"])
        return build_site_health_snapshot(run.pk)

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def post(self, client, body, base=None):
        return client.post(base or self.base, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def request(self, **changes):
        body = {"request_key": "document-key-0001", "template": "site_health_overview", "title": "Monthly health",
                "sources": [{"kind": "site_health", "source_id": self.snapshot.pk}]}
        body.update(changes)
        return body

    def test_create_freezes_widgets_replays_by_key_and_is_immutable(self):
        owner = self.client_for(self.owner)
        created = self.post(owner, self.request())
        self.assertEqual(created.status_code, 201, created.content)
        self.assertIn("no-store", created["Cache-Control"])
        summary = created.json()["document"]
        self.assertEqual((summary["template"], summary["widget_kinds"], summary["state"]),
                         ("site_health_overview", ["site_health"], "frozen_document"))
        document = ProjectReportDocument.objects.get(pk=summary["id"])
        self.assertEqual(document.widgets, [build_widget(self.project, "site_health", self.snapshot.pk)])
        replay = self.post(owner, self.request())
        self.assertEqual((replay.status_code, replay.json()["document"]["id"]), (200, document.pk))
        self.assertEqual(self.post(owner, self.request(title="Another title")).status_code, 409)
        self.assertEqual(ProjectReportDocument.objects.count(), 1)
        # A later suppression changes a fresh widget but never the issued document.
        suppress_issue(project=self.project, actor=self.owner, issue_type="raw_title_missing_candidate",
                       url=None, reason="Known and accepted")
        self.assertNotEqual(build_widget(self.project, "site_health", self.snapshot.pk), document.widgets[0])
        detail = owner.get(f"{self.base}{document.pk}/")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["document"]["widgets"], document.widgets)
        listing = owner.get(self.base).json()
        self.assertEqual([row["id"] for row in listing["documents"]], [document.pk])
        self.assertEqual({row["key"] for row in listing["templates"]}, set(TEMPLATES))
        with self.assertRaises(ValidationError):
            document.save()
        tampered = ProjectReportDocument(project=self.project, created_by=self.owner, request_key="document-key-0002",
            template="site_health_overview", title="Tampered", widgets=document.widgets,
            content_sha256="0" * 64, size_bytes=document.size_bytes)
        with self.assertRaises(ValidationError):
            tampered.save()

    def test_template_title_and_source_validation(self):
        source = {"kind": "site_health", "source_id": self.snapshot.pk}
        bad = [{"template": "unknown"}, {"template": []}, {"sources": [{"kind": {}, "source_id": 1}]},
               {"template": "site_health_overview", "sources": [source, source]},
               {"sources": [{"kind": "unknown_kind", "source_id": 1}]},
               {"sources": []},
               {"template": "custom", "sources": [source] * (MAX_WIDGETS + 1)},
               {"title": ""}, {"title": " padded "}, {"title": "x" * 121}, {"title": "tab\there"},
               {"request_key": "short"},
               {"sources": [{"kind": "site_health"}]}]
        for changes in bad:  # called directly: the API shares this function and has a 5/h write budget
            with self.assertRaises(ValidationError, msg=changes):
                create_report_document(project=self.project, actor=self.owner, **self.request(**changes))
        for source_id in (True, 0, 10**20):  # a source that is not a project snapshot id is simply not found
            with self.assertRaises(PermissionDenied, msg=source_id):
                create_report_document(project=self.project, actor=self.owner, **self.request(
                    sources=[{"kind": "site_health", "source_id": source_id}]))
        self.assertEqual(ProjectReportDocument.objects.count(), 0)
        owner = self.client_for(self.owner)
        self.assertEqual(self.post(owner, self.request(template="unknown")).status_code, 409)
        self.assertEqual(self.post(owner, self.request(template=[])).status_code, 409)
        self.assertEqual(self.post(owner, self.request(
            sources=[{"kind": {}, "source_id": 1}])).status_code, 409)
        self.assertEqual(self.post(owner, self.request(
            sources=[{"kind": "site_health", "source_id": 10**20}])).status_code, 404)
        cache.clear()  # each POST spends the 5/h/user report_export budget; reset it for the remaining cases
        extra = self.request()
        extra["extra"] = 1
        self.assertEqual(self.post(owner, extra).status_code, 409)
        self.assertEqual(self.post(owner, self.request(template="custom",
                                                        sources=[source] * 3, request_key="document-key-0003")).status_code, 201)
        self.assertEqual(ProjectReportDocument.objects.count(), 1)

    def test_viewer_reads_and_creates_but_outsiders_and_foreign_sources_are_not_found(self):
        viewer_user = self.user("documents-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        created = self.post(viewer, self.request())
        self.assertEqual(created.status_code, 201, created.content)
        document_id = created.json()["document"]["id"]
        self.assertEqual(viewer.get(f"{self.base}{document_id}/").status_code, 200)
        stranger = self.user("documents-stranger@example.com")
        other_org = create_organization(user=stranger, name="Other documents org")
        other = create_project(organization=other_org, user=stranger, name="Other documents project",
                               canonical_origin="https://other-documents.example.com")
        foreign_snapshot = self.health_snapshot(other, "https://other-documents.example.com", stranger)
        outsider = self.client_for(stranger)
        self.assertEqual(outsider.get(self.base).status_code, 404)
        self.assertEqual(self.post(outsider, self.request(request_key="document-key-0009")).status_code, 404)
        self.assertEqual(outsider.get(f"{self.base}{document_id}/").status_code, 404)
        owner = self.client_for(self.owner)
        foreign = self.request(request_key="document-key-0010",
                               sources=[{"kind": "site_health", "source_id": foreign_snapshot.pk}])
        self.assertEqual(self.post(owner, foreign).status_code, 404)
        self.assertEqual(ProjectReportDocument.objects.filter(project=self.project).count(), 1)
        # A document of this project is not readable through another project's path.
        other_base = f"/api/organizations/{other_org.pk}/projects/{other.pk}/report-documents/"
        self.assertEqual(outsider.get(f"{other_base}{document_id}/").status_code, 404)
        self.assertEqual(outsider.get(other_base).json()["documents"], [])

    def test_documents_are_exported_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        owner = self.client_for(self.owner)
        mine = self.post(owner, self.request()).json()["document"]["id"]
        stranger = self.user("documents-erasure@example.com")
        other_org = create_organization(user=stranger, name="Other erasure org")
        other = create_project(organization=other_org, user=stranger, name="Other erasure project",
                               canonical_origin="https://other-erasure.example.com")
        other_snapshot = self.health_snapshot(other, "https://other-erasure.example.com", stranger)
        theirs = self.post(self.client_for(stranger), self.request(sources=[
            {"kind": "site_health", "source_id": other_snapshot.pk}]),
            base=f"/api/organizations/{other_org.pk}/projects/{other.pk}/report-documents/").json()["document"]["id"]
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReportDocument", after_id=0, through_id=mine)
        self.assertEqual([row["id"] for row in exported["rows"]], [mine])
        self.assertNotIn("request_key", exported["rows"][0])
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportDocument.objects.filter(pk=mine).exists())
        self.assertTrue(ProjectReportDocument.objects.filter(pk=theirs).exists())
