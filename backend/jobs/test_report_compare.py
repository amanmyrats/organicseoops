import hashlib
from datetime import timedelta

from cryptography.fernet import Fernet
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import DomainAlias, MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project

from .models import CrawlRun, ProjectReportDocument, SiteHealthSnapshot
from .report_compare import COMPARE_METHOD, COMPARISON_KEYS
from .report_documents import _encode, create_report_document
from .report_widgets import WIDGET_KEYS, build_widget
from . import (test_backlink_compare as compare_fixtures, test_dataforseo_profiles as profiles,
               test_report_documents as document_fixtures)

@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class SiteHealthCompareDocumentTests(TransactionTestCase):
    # Helpers borrowed through the module, so the document tests themselves are not collected here.
    setUp = document_fixtures.ReportDocumentTests.setUp
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot
    client_for = document_fixtures.ReportDocumentTests.client_for
    post = document_fixtures.ReportDocumentTests.post

    def body(self, key, source_id, compare_source_id=None, kind="site_health", template="site_health_overview"):
        source = {"kind": kind, "source_id": source_id}
        if compare_source_id is not None:
            source["compare_source_id"] = compare_source_id
        return {"request_key": key, "template": template, "title": "Health compared", "sources": [source]}

    def test_compare_is_frozen_counts_only_replayed_by_key_and_plain_widgets_keep_their_shape(self):
        previous = self.snapshot
        current = self.health_snapshot(self.project, "https://documents.example.com", self.owner)
        owner = self.client_for(self.owner)
        created = self.post(owner, self.body("compare-key-0001", current.pk, previous.pk))
        self.assertEqual(created.status_code, 201, created.content)
        document = ProjectReportDocument.objects.get(pk=created.json()["document"]["id"])
        widget = document.widgets[0]
        self.assertEqual(set(widget), WIDGET_KEYS | {"comparison"})
        self.assertEqual({key: value for key, value in widget.items() if key != "comparison"},
                         build_widget(self.project, "site_health", current.pk))
        comparison = widget["comparison"]
        self.assertEqual(set(comparison), COMPARISON_KEYS)
        self.assertTrue(comparison["method"].startswith(COMPARE_METHOD + "/site_health/"))
        self.assertEqual(comparison["previous_source"]["site_health_snapshot_id"], previous.pk)
        self.assertEqual(comparison["data"]["score_change"], 0)  # both crawls stored the same facts
        self.assertEqual(comparison["data"]["previous_score"], widget["data"]["score"])
        self.assertTrue(comparison["limitations"])
        self.assertNotIn("documents.example.com/untitled", str(comparison))  # counts only, never URL lists
        # The same key and compare replays; the same key with another compare (or none) is a different document.
        replay = self.post(owner, self.body("compare-key-0001", current.pk, previous.pk))
        self.assertEqual((replay.status_code, replay.json()["document"]["id"]), (200, document.pk))
        self.assertEqual(self.post(owner, self.body("compare-key-0001", current.pk)).status_code, 409)
        plain = self.post(owner, self.body("compare-key-0002", current.pk)).json()["document"]["id"]
        self.assertNotIn("comparison", ProjectReportDocument.objects.get(pk=plain).widgets[0])
        detail = owner.get(f"{self.base}{document.pk}/").json()["document"]
        self.assertEqual(detail["widgets"][0]["comparison"], comparison)
        # A stored comparison of the wrong shape or on a kind without compare support is refused by the model.
        for bad in ({**widget, "comparison": {"method": "x"}}, {**widget, "comparison": None}):
            data = _encode([bad])  # a correct digest, so only the comparison shape is wrong
            tampered = ProjectReportDocument(project=self.project, created_by=self.owner, request_key="compare-key-0009",
                template="site_health_overview", title="Tampered", widgets=[bad],
                content_sha256=hashlib.sha256(data).hexdigest(), size_bytes=len(data))
            with self.assertRaises(ValidationError):
                tampered.save()

    def test_order_kind_method_and_tenant_rules(self):
        stranger = self.user("compare-stranger@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Other compare org"),
                               user=stranger, name="Other compare project", canonical_origin="https://other-compare.example.com")
        foreign = self.health_snapshot(other, "https://other-compare.example.com", stranger)
        current = self.health_snapshot(self.project, "https://documents.example.com", self.owner)
        cases = [(current.pk, current.pk), (self.snapshot.pk, current.pk), (current.pk, True), (current.pk, "1"),
                 (current.pk, 0)]
        for source_id, compare_id in cases:  # same, newer or malformed compare ids are refused before any lookup
            with self.assertRaises(ValidationError, msg=(source_id, compare_id)):
                create_report_document(project=self.project, actor=self.owner,
                                       **self.body("compare-key-0101", source_id, compare_id))
        with self.assertRaises(ValidationError):  # rank overview carries its own previous period
            create_report_document(project=self.project, actor=self.owner, **self.body(
                "compare-key-0102", self.project.pk, 1, kind="rank_overview", template="custom"))
        with self.assertRaises(PermissionDenied):  # an earlier snapshot of another project is simply not found
            create_report_document(project=self.project, actor=self.owner,
                                   **self.body("compare-key-0103", current.pk, foreign.pk))
        owner = self.client_for(self.owner)
        self.assertEqual(self.post(owner, self.body("compare-key-0104", current.pk, foreign.pk)).status_code, 404)
        self.assertEqual(self.post(owner, self.body("compare-key-0105", current.pk, current.pk + 1)).status_code, 409)
        SiteHealthSnapshot.objects.filter(pk=self.snapshot.pk).update(method_version="site-health-v0")
        with self.assertRaises(ValidationError):  # another method version is not like-for-like
            create_report_document(project=self.project, actor=self.owner,
                                   **self.body("compare-key-0106", current.pk, self.snapshot.pk))
        SiteHealthSnapshot.objects.filter(pk=self.snapshot.pk).update(method_version=current.method_version)
        completed = self.snapshot.crawl_run.completed_at  # a smaller id whose crawl finished later is not "earlier"
        CrawlRun.objects.filter(pk=self.snapshot.crawl_run_id).update(completed_at=completed + timedelta(days=2))
        with self.assertRaises(ValidationError):
            create_report_document(project=self.project, actor=self.owner,
                                   **self.body("compare-key-0108", current.pk, self.snapshot.pk))
        CrawlRun.objects.filter(pk=self.snapshot.crawl_run_id).update(completed_at=completed)
        viewer_user = self.user("compare-viewer@example.com")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        self.assertEqual(self.post(viewer, self.body("compare-key-0107", current.pk, self.snapshot.pk)).status_code, 201)
        self.assertEqual(ProjectReportDocument.objects.count(), 1)


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkCompareDocumentTests(TransactionTestCase):
    setUp_base = compare_fixtures.BacklinkCompareApiTests.setUp_base
    setUp_profiles = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job
    payload = compare_fixtures.BacklinkCompareApiTests.payload
    snapshot = compare_fixtures.BacklinkCompareApiTests.snapshot

    def setUp(self):
        self.setUp_profiles()
        DomainAlias.objects.create(organization=self.organization, project=self.project, origin="https://alias.example.com")

    def test_backlink_compare_freezes_membership_counts_of_the_same_target_only(self):
        first = self.snapshot("report-compare-01", "https://a.example.org/p", "https://b.example.org/p")
        alias = self.snapshot("report-compare-02", "https://z.example.org/p", origin="https://alias.example.com")
        second = self.snapshot("report-compare-03", "https://b.example.org/p", "https://c.example.org/p")
        sources = [{"kind": "backlink_sample", "source_id": second.pk, "compare_source_id": first.pk}]
        document, created = create_report_document(project=self.project, actor=self.owner, request_key="report-compare-1",
                                                   template="custom", title="Backlinks compared", sources=sources)
        self.assertTrue(created)
        comparison = document.widgets[0]["comparison"]
        self.assertEqual(comparison["previous_source"]["job_id"], first.pk)
        self.assertEqual(comparison["data"]["absence_meaning"], "absence_from_sample_never_proves_unlinked_or_lost")
        pages, hosts = comparison["data"]["referring_pages"], comparison["data"]["referring_hosts"]
        self.assertEqual((pages["entered"], pages["left"], pages["unchanged"], pages["new"], pages["lost"]), (1, 1, 1, 0, 0))
        self.assertEqual((hosts["entered"], hosts["left"], hosts["unchanged"]), (1, 1, 1))
        self.assertNotIn("a.example.org", str(comparison))  # no page URLs or host names in the comparison
        with self.assertRaises(ValidationError):  # another target (alias hostname) is not comparable
            create_report_document(project=self.project, actor=self.owner, request_key="report-compare-2",
                                   template="custom", title="Backlinks compared",
                                   sources=[{"kind": "backlink_sample", "source_id": second.pk, "compare_source_id": alias.pk}])
