import re
from types import SimpleNamespace
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization
from tenancy.services import create_organization, create_project

from . import test_report_documents as document_fixtures
from .models import ProjectReportDocument, ProjectReportSummary
from .report_delivery import preview, queue_delivery
from .report_documents import create_report_document
from .report_summary import check_sentences, record_draft, review_summary, widget_sections
from .report_summary_models import sentences_digest
from . import test_report_delivery as delivery_fixtures  # a module import, so its test classes do not run twice
from .test_report_delivery import ENABLED


class ReportSummaryCheckTests(SimpleTestCase):
    def document(self):
        clicks = {"kind": "search_console_summary", "as_of": "2026-11-01",
                  "evidence_label": "search_console_stored_provider_totals_top_rows_only",
                  "data": {"clicks": 1234, "ctr": 0.5, "top_queries": ["query with 4242 in it"],
                           "note": "crawled text 5151"}, "limitations": []}
        health = {"kind": "site_health", "as_of": "2026-10-20", "evidence_label": None, "data": {"score": 80},
                  "limitations": []}
        return SimpleNamespace(pk=7, widgets=[clicks, health])

    def test_each_sentence_cites_an_existing_widget_and_only_numbers_its_section_shows(self):
        document = self.document()
        self.assertNotIn("4242", widget_sections(document, "en")[0]["text"])  # crawled strings are never evidence
        rows = [{"widget": 1, "text": "Clicks reached 1,234 by 2026-11-01."},
                {"widget": 1, "text": "  The click-through rate was 0.5.  "},
                {"widget": 2, "text": "The site health score is 80."},
                {"widget": 1, "text": "The site health score is 80."},  # 80 is only in widget 2
                {"widget": 1, "text": "Clicks were 1.234."},  # an English decimal, not 1234
                {"widget": 1, "text": "The rate was 50%."},
                {"widget": 1, "text": "A query mentioned 4242."},  # only inside a dropped crawled string
                {"widget": 1, "text": "There were 11 errors."},  # 11 is only part of the shown date
                {"widget": 1, "text": "Clicks reached 1,234 by 2026-01-11."},  # a date it does not show
                {"widget": 1, "text": "Read more at https://evil.example/x"},
                {"widget": 1, "text": "Write to sales@example.com"}, {"widget": 1, "text": "== Fake heading =="},
                {"widget": 1, "text": "   "}, {"widget": 1, "text": "x" * 301}, {"widget": 1, "text": 5},
                {"widget": 0, "text": "Fine."}, {"widget": 3, "text": "Fine."}, {"widget": True, "text": "Fine."},
                {"widget": "1", "text": "Fine."}]
        kept, dropped = check_sentences(document, rows, "en")
        self.assertEqual(kept, [{"widget": 1, "text": "Clicks reached 1,234 by 2026-11-01."},
                                {"widget": 1, "text": "The click-through rate was 0.5."},
                                {"widget": 2, "text": "The site health score is 80."}])
        self.assertEqual(dropped, {"number_not_in_widget": 6, "text_refused": 6, "unknown_widget": 4})
        turkish, dropped = check_sentences(document, [
            {"widget": 1, "text": "Tıklamalar 01.11.2026 itibarıyla 1.234 oldu; oran 0,5."},
            {"widget": 1, "text": "Oran 0.5 oldu."}], "tr")  # a Turkish 0.5 reads as two numbers, 0 and 5
        self.assertEqual((len(turkish), dropped), (1, {"number_not_in_widget": 1}))
        kept, dropped = check_sentences(document, [{"widget": 2, "text": f"Point {n}."} for n in ["80"] * 9], "en")
        self.assertEqual((len(kept), dropped), (8, {"over_limit": 1}))
        for bad in ("not a list", [{"widget": 1, "text": "Fine.", "extra": 1}], [["widget", 1]],
                    [{"widget": 1, "text": "Fine."}] * 21):
            with self.assertRaises(ValidationError):
                check_sentences(document, bad, "en")
        with self.assertRaises(ValidationError):
            check_sentences(document, [], "de")


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportSummaryTests(TransactionTestCase):
    setUp = delivery_fixtures.ReportEmailDeliveryTests.setUp
    setUp_documents = delivery_fixtures.ReportEmailDeliveryTests.setUp_documents
    user = delivery_fixtures.ReportEmailDeliveryTests.user
    health_snapshot = delivery_fixtures.ReportEmailDeliveryTests.health_snapshot
    member = delivery_fixtures.ReportEmailDeliveryTests.member

    def shown_figure(self, language="en"):
        """A figure the real site_health document's email section shows (read as stored, like every email)."""
        stored = ProjectReportDocument.objects.get(pk=self.document.pk)
        name, value = re.search(r"\n  ([a-z_.]+): (\d+)\n", widget_sections(stored, language)[0]["text"]).groups()
        return re.sub(r"[_.]", " ", name), value

    def shown(self, language="en", actor=None):
        return preview(project=self.project, actor=actor or self.owner, document_id=self.document.pk,
                       recipient="reader@example.invalid", language=language)

    def review(self, summary, decision, actor=None, **changes):
        values = {"project": self.project, "actor": actor or self.owner, "summary_id": summary.pk,
                  "decision": decision, "sentences_sha256": summary.sentences_sha256}
        values.update(changes)
        return review_summary(**values)

    def test_a_checked_draft_joins_the_real_report_email_only_after_an_owner_or_admin_approves_it(self):
        name, value = self.shown_figure()
        sentence = f"The {name} figure is {value}."
        before = self.shown()
        summary = record_draft(document=self.document, language="en", rows=[
            {"widget": 1, "text": sentence}, {"widget": 1, "text": "It rose by 98765."}, {"widget": 2, "text": "x."}])
        self.assertEqual((summary.state, summary.sentences, summary.dropped),
                         ("drafted", [{"widget": 1, "text": sentence}],
                          {"number_not_in_widget": 1, "unknown_widget": 1}))
        with self.assertRaises(ValidationError):  # one open summary per document and language
            record_draft(document=self.document, language="en", rows=[{"widget": 1, "text": sentence}])
        with self.assertRaises(ValidationError):
            record_draft(document=self.document, language="en", rows=[{"widget": 1, "text": "Up 98765."}])
        # A draft is never in the email.
        self.assertEqual((self.shown()["body"], self.shown()["summary_id"]), (before["body"], None))
        viewer = self.member("summary-viewer@example.com", MembershipRole.VIEWER)
        admin = self.member("summary-admin@example.com", MembershipRole.ADMIN)
        stranger = self.user("summary-stranger@example.com")
        foreign_project = create_project(organization=create_organization(user=stranger, name="Summary stranger org"),
            user=stranger, name="Summary stranger project", canonical_origin="https://summary-stranger.example.com")
        for actor in (viewer, stranger):
            with self.assertRaises(PermissionDenied):
                self.review(summary, "approve", actor=actor)
        with self.assertRaises(PermissionDenied):  # another project's id: never says which
            review_summary(project=foreign_project, actor=stranger, summary_id=summary.pk, decision="approve",
                           sentences_sha256=summary.sentences_sha256)
        for bad in ({"sentences_sha256": "0" * 64}, {"decision": "publish"}, {"summary_id": "1"}):
            with self.assertRaises(ValidationError, msg=bad):
                self.review(summary, bad.pop("decision", "approve"), **bad)
        approved = self.review(summary, "approve", actor=admin)
        self.assertEqual((approved.state, approved.reviewed_by_id), ("approved", admin.pk))
        self.assertEqual(self.review(summary, "approve").reviewed_by_id, admin.pk)  # a double click changes nothing
        with self.assertRaises(ValidationError):
            self.review(summary, "reject")
        approved.sentences = [{"widget": 1, "text": "Changed after approval."}]
        with self.assertRaises(ValidationError):
            approved.save()
        # The approved summary joins the English email with its cited section; the old approval is refused.
        shown = self.shown()
        self.assertEqual(shown["summary_id"], summary.pk)
        self.assertIn("\nSummary (drafted by AI from the figures below, then reviewed and approved by a member of ",
                      shown["body"])
        self.assertIn(f"\n  - {sentence} (section 1: Site health)\n", shown["body"])
        self.assertNotEqual(shown["message_sha256"], before["message_sha256"])
        approval = {"project": self.project, "actor": self.owner, "document_id": self.document.pk,
                    "recipient": "reader@example.invalid", "language": "en", "acknowledge_external_delivery": True}
        with self.assertRaisesMessage(ValidationError, "preview it again"):
            queue_delivery(**approval, message_sha256=before["message_sha256"])
        delivery = queue_delivery(**approval, message_sha256=shown["message_sha256"])
        self.assertIn(sentence, delivery.body)
        self.assertNotIn(sentence, self.shown("tr")["body"])  # it joins only messages in its language
        # A row changed behind the guard (even with a matching digest) never joins an email.
        tampered = [{"widget": 1, "text": "It rose by 98765."}]
        ProjectReportSummary.objects.filter(pk=summary.pk).update(
            sentences=tampered, sentences_sha256=sentences_digest(self.document.pk, "en", tampered))
        self.assertEqual((self.shown()["summary_id"], self.shown()["body"]), (None, before["body"]))
        # Withdrawing still works on such a row; it frees the language for a new draft, which a person can reject.
        withdrawn = self.review(summary, "withdraw",
                                sentences_sha256=sentences_digest(self.document.pk, "en", tampered))
        self.assertEqual((withdrawn.state, withdrawn.withdrawn_by_id, withdrawn.reviewed_by_id),
                         ("withdrawn", self.owner.pk, admin.pk))
        self.assertEqual(self.shown()["body"], before["body"])
        again = record_draft(document=self.document, language="en", rows=[{"widget": 1, "text": sentence}])
        self.assertEqual(self.review(again, "reject").state, "rejected")
        self.assertEqual(self.shown()["body"], before["body"])
        turkish = record_draft(document=self.document, language="tr",
                               rows=[{"widget": 1, "text": f"Rakam {self.shown_figure('tr')[1]}."}])
        self.review(turkish, "approve")
        self.assertIn("(bölüm 1: Site sağlığı)\n", self.shown("tr")["body"])
        with patch("jobs.report_summary._authority", side_effect=PermissionDenied):  # billing loss reads as foreign
            with self.assertRaises(PermissionDenied):
                self.review(turkish, "withdraw")

    def test_summaries_are_exported_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        name, value = self.shown_figure()
        mine = self.review(record_draft(document=self.document, language="en",
                                        rows=[{"widget": 1, "text": f"The {name} figure is {value}."}]), "approve")
        stranger = self.user("summary-erasure@example.com")
        other_project = create_project(organization=create_organization(user=stranger, name="Summary erasure org"),
            user=stranger, name="Summary erasure project", canonical_origin="https://summary-erasure.example.com")
        theirs_document, _ = create_report_document(project=other_project, actor=stranger,
            request_key="summary-doc-0003", template="site_health_overview", title="Theirs", sources=[{
                "kind": "site_health", "source_id": self.health_snapshot(
                    other_project, "https://summary-erasure.example.com", stranger).pk}])
        theirs = record_draft(document=theirs_document, language="tr", rows=[{"widget": 1, "text": "Hazır."}])
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReportSummary", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertEqual((row["document_id"], row["state"], row["sentences"], row["reviewed_by_id"]),
                         (self.document.pk, "approved", mine.sentences, self.owner.pk))
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReportSummary.objects.filter(pk=mine.pk).exists())
        self.assertFalse(ProjectReportDocument.objects.filter(pk=self.document.pk).exists())
        self.assertTrue(ProjectReportSummary.objects.filter(pk=theirs.pk).exists())
        self.assertTrue(ProjectReportDocument.objects.filter(pk=theirs_document.pk).exists())
