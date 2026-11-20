import json
import re
from unittest.mock import patch

from django.test import Client, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole
from tenancy.services import create_organization, create_project

from .models import JobRun, ProjectReportDocument, ProjectReportSummary
from .report_documents import create_report_document
from .report_summary import record_draft, widget_sections
from .report_summary_job import HANDLER
from .usage import UsageLimitError
from . import test_report_documents as document_fixtures  # module imports, so their test classes do not run twice
from . import test_report_summary_job as job_fixtures
from .test_report_delivery import ENABLED


def _figure(document, language="en"):
    """A figure the stored document's first email section shows."""
    stored = ProjectReportDocument.objects.get(pk=document.pk)
    name, value = re.search(r"\n  ([a-z_.]+): (\d+)\n", widget_sections(stored, language)[0]["text"]).groups()
    return f"Rakam {value}." if language == "tr" else f"The {re.sub(r'[_.]', ' ', name)} figure is {value}."


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportSummaryApiTests(TransactionTestCase):
    # The queue budget (`ai_text_request`) is 10/h/user and 30/h/ip, shared by every client of a test.
    setUp = job_fixtures.ReportSummaryJobTests.setUp  # real site_health document, models, dispatch patched
    setUp_delivery = job_fixtures.ReportSummaryJobTests.setUp_delivery
    setUp_documents = job_fixtures.ReportSummaryJobTests.setUp_documents  # also clears the rate-limit cache
    user = job_fixtures.ReportSummaryJobTests.user
    health_snapshot = job_fixtures.ReportSummaryJobTests.health_snapshot
    member = job_fixtures.ReportSummaryJobTests.member
    client_for = document_fixtures.ReportDocumentTests.client_for

    @property
    def summaries(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/report-summaries/"

    def post(self, client, body, path=None):
        cookie = client.cookies.get("csrftoken")
        return client.post(path or self.summaries, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=cookie.value if cookie else "")

    def queue(self, client, key, **changes):
        return self.post(client, {"idempotency_key": key, **self.data, **changes})

    def review(self, client, summary_id, decision, sentences_sha256):
        return self.post(client, {"decision": decision, "sentences_sha256": sentences_sha256},
                         f"{self.summaries}{summary_id}/review/")

    def foreign(self):
        stranger = self.user("summary-api-stranger@example.com")
        project = create_project(organization=create_organization(user=stranger, name="Summary API stranger"),
            user=stranger, name="Summary API stranger project", canonical_origin="https://summary-api.example.com")
        document, _ = create_report_document(project=project, actor=stranger, request_key="summary-api-doc-0001",
            template="site_health_overview", title="Theirs", sources=[{"kind": "site_health", "source_id":
                self.health_snapshot(project, "https://summary-api.example.com", stranger).pk}])
        summary = record_draft(document=document, language="en", rows=[{"widget": 1, "text": _figure(document)}])
        return stranger, document, summary

    def test_members_read_owners_and_admins_queue_drafts_and_tenants_and_budgets_stay_apart(self):
        stranger_user, foreign_document, foreign_summary = self.foreign()
        stranger = self.client_for(stranger_user)
        viewer = self.client_for(self.member("summary-api-viewer@example.com", MembershipRole.VIEWER))
        member = self.client_for(self.member("summary-api-member@example.com", MembershipRole.MEMBER))
        admin = self.client_for(self.member("summary-api-admin@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        review_path = f"{self.summaries}{foreign_summary.pk}/review/"
        # Anonymous 401 and non-member 404 on every route; viewers and members read but never queue or review.
        self.assertEqual(Client().get(self.summaries).status_code, 401)
        for path in (self.summaries, review_path):
            self.assertEqual(Client().post(path, data="{}", content_type="application/json").status_code, 401)
            self.assertEqual(self.post(stranger, {}, path).status_code, 404)
        self.assertEqual(stranger.get(self.summaries).status_code, 404)
        listed = viewer.get(self.summaries).json()
        self.assertEqual((listed["summaries"], listed["drafts"], listed["can_review"]), ([], [], False))
        self.assertEqual((member.get(self.summaries).status_code, owner.get(self.summaries).json()["can_review"]),
                         (200, True))
        for client in (viewer, member):  # D435: a member may launch jobs, but drafting takes an owner/admin's slot
            self.assertEqual(self.queue(client, "summary-api-role").status_code, 403)
            self.assertEqual(self.review(client, foreign_summary.pk, "approve", "0" * 64).status_code, 403)
        self.assertFalse(JobRun.objects.filter(project=self.project, handler=HANDLER).exists())
        # Bad bodies, another project's document and a text-only model are refused unqueued (409, never a 500).
        for number, bad in enumerate(({"document_id": foreign_document.pk}, {"language": "de"}, {"language": ["en"]},
                                      {"model_id": "1"}, {"model_id": self.text_model.pk},
                                      {"ai_processing_permission": False}, {"max_cost_usd": 5}, {"extra": 1},
                                      {"idempotency_key": 5}, {"idempotency_key": "k" * 65},
                                      {"idempotency_key": "a\u0000b"})):
            client = owner if number % 2 else admin  # each user stays inside its 10/h queue budget
            self.assertEqual(self.queue(client, f"summary-api-bad-{number}", **bad).status_code, 409, bad)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # The admin queues; the same key replays the same job; a second draft of that report and language waits.
        accepted = self.queue(admin, "summary-api-1")
        self.assertEqual(accepted.status_code, 202)
        draft = accepted.json()["draft"]
        self.assertEqual((draft["document_id"], draft["language"], draft["status"], draft["requested_by"],
                          draft["summary_id"]), (self.document.pk, "en", "queued", "you", None))
        self.assertEqual(self.queue(admin, "summary-api-1").json()["draft"]["id"], draft["id"])
        running = self.queue(owner, "summary-api-2")
        self.assertEqual((running.status_code, running.json()["errors"][0]["code"]), (409, "summary_in_flight"))
        self.assertIn("already running", running.json()["errors"][0]["message"])
        # Billing loss reads like a foreign report (404); an exhausted AI allowance is 429; nothing is queued.
        with patch("jobs.report_delivery.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.queue(owner, "summary-api-3", language="tr").status_code, 404)
        with patch("jobs.usage.reserve_usage", side_effect=UsageLimitError("no", category="ai_allowance_unavailable")):
            limited = self.queue(owner, "summary-api-4", language="tr")
        self.assertEqual((limited.status_code, limited.json()["errors"][0]["code"]), (429, "ai_allowance_unavailable"))
        self.assertEqual(list(JobRun.objects.filter(handler=HANDLER, project=self.project).values_list("pk", flat=True)),
                         [draft["id"]])
        # Every member sees the draft job without its model, account, budget or prompt; other projects stay apart.
        seen = viewer.get(self.summaries)
        self.assertEqual([(row["id"], row["requested_by"]) for row in seen.json()["drafts"]],
                         [(draft["id"], "another_member")])
        self.assertEqual(seen.json()["summaries"], [])  # the foreign draft is not listed
        for private in ("model_id", "account_id", "max_cost_usd", "Sections (JSON)"):
            self.assertNotIn(private, seen.content.decode())
        # Another project's summary is not found on review, never named; both writes are rate limited.
        self.assertEqual(self.review(owner, foreign_summary.pk, "approve", foreign_summary.sentences_sha256).status_code,
                         404)
        foreign_summary.refresh_from_db()
        self.assertEqual(foreign_summary.state, "drafted")
        with patch("jobs.report_summary_api.ratelimit.consume", return_value=False):
            self.assertEqual(self.queue(owner, "summary-api-5", language="tr").status_code, 429)
            self.assertEqual(self.review(owner, foreign_summary.pk, "approve", "0" * 64).status_code, 429)

    def test_a_listed_draft_is_approved_rejected_or_withdrawn_only_as_shown(self):
        viewer = self.client_for(self.member("summary-review-viewer@example.com", MembershipRole.VIEWER))
        admin = self.client_for(self.member("summary-review-admin@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        sentence = _figure(self.document)
        summary = record_draft(document=self.document, language="en", rows=[{"widget": 1, "text": sentence}])
        listed = viewer.get(self.summaries).json()["summaries"]
        self.assertEqual(len(listed), 1)
        row = listed[0]
        self.assertEqual((row["id"], row["state"], row["sentences"], row["sentences_sha256"], row["dropped"],
                          row["reviewed_by"], row["withdrawn_by"]),
                         (summary.pk, "drafted", [{"widget": 1, "section_label": "Site health", "text": sentence}],
                          summary.sentences_sha256, {}, None, None))
        # An open summary takes its language's slot, so a new draft is refused before anyone pays for it.
        taken = self.queue(owner, "summary-review-1")
        self.assertEqual((taken.status_code, taken.json()["errors"][0]["code"]), (409, "summary_open"))
        # Only the exact shown draft can be reviewed; wrong-typed or unknown decisions are 409, never a 500.
        for decision, digest in (("approve", "0" * 64), ("publish", summary.sentences_sha256),
                                 (["approve"], summary.sentences_sha256), ("approve", 5), ("withdraw", summary.sentences_sha256)):
            self.assertEqual(self.review(admin, summary.pk, decision, digest).status_code, 409, decision)
        self.assertEqual(self.post(admin, {"decision": "approve", "sentences_sha256": summary.sentences_sha256,
                                           "extra": 1}, f"{self.summaries}{summary.pk}/review/").status_code, 409)
        self.assertEqual(self.review(viewer, summary.pk, "approve", summary.sentences_sha256).status_code, 403)
        with patch("jobs.report_delivery.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.review(admin, summary.pk, "approve", summary.sentences_sha256).status_code, 404)
        approved = self.review(admin, summary.pk, "approve", summary.sentences_sha256)
        self.assertEqual(approved.status_code, 200)
        self.assertEqual((approved.json()["summary"]["state"], approved.json()["summary"]["reviewed_by"]),
                         ("approved", "you"))
        replay = self.review(admin, summary.pk, "approve", summary.sentences_sha256)  # a double click
        self.assertEqual((replay.status_code, replay.json()["summary"]["state"]), (200, "approved"))
        rejected = self.review(owner, summary.pk, "reject", summary.sentences_sha256)
        self.assertEqual((rejected.status_code, rejected.json()["errors"][0]["message"]),
                         (409, "This summary was already reviewed."))
        withdrawn = self.review(owner, summary.pk, "withdraw", summary.sentences_sha256).json()["summary"]
        self.assertEqual((withdrawn["state"], withdrawn["reviewed_by"], withdrawn["withdrawn_by"]),
                         ("withdrawn", "another_member", "you"))
        # A Turkish draft carries its Turkish section label; a rejected draft frees the slot again.
        turkish = record_draft(document=self.document, language="tr",
                               rows=[{"widget": 1, "text": _figure(self.document, "tr")}])
        rejected = self.review(owner, turkish.pk, "reject", turkish.sentences_sha256).json()["summary"]
        self.assertEqual((rejected["state"], rejected["sentences"][0]["section_label"], rejected["reviewed_by"]),
                         ("rejected", "Site sağlığı", "you"))
        self.assertEqual([row["state"] for row in viewer.get(self.summaries).json()["summaries"]],
                         ["rejected", "withdrawn"])
        self.assertEqual(ProjectReportSummary.objects.get(pk=summary.pk).state, "withdrawn")
        self.assertEqual(self.queue(owner, "summary-review-2").status_code, 202)
