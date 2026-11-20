from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied
from django.test import SimpleTestCase, TestCase
from django.utils import timezone

from tenancy.models import ProjectConfiguration
from tenancy.services import create_organization, create_project

from .brand_profile import MAX_PAGES, MAX_PAGE_BYTES, METHOD, build_evidence, validate_proposals
from .models import CrawlPageSnapshot, CrawlRun, JobRun, JobStatus

ORIGIN = "https://brand.example.com"


def evidence(**segments):
    return {"method": METHOD, "pages": [{"url": ORIGIN + "/", "segments": [
        {"kind": kind, "text": text} for kind, text in segments.items()]}]}


class BrandProfileValidationTests(SimpleTestCase):
    def row(self, field, value, quote, url=ORIGIN + "/"):
        return {"field": field, "value": value, "source_url": url, "quote": quote}

    def test_each_drop_reason_and_the_kept_rows(self):
        found = evidence(title="Acme Plumbing | Emergency plumber in Leeds",
                         meta_description="We fix leaking pipes for homeowners across West Yorkshire.")
        rows = [
            self.row("brand_name", "Acme Plumbing", "Acme Plumbing | Emergency plumber"),
            self.row("brand_name", "acme plumbing", "Acme Plumbing | Emergency plumber"),  # duplicate (casefold)
            self.row("location", "Leeds", "Emergency plumber in Leeds"),
            self.row("audience", "Homeowners in West Yorkshire", "fix leaking pipes for homeowners"),
            self.row("offer", "Pipe repair", "fix leaking pipes for homeowners"),  # already configured
            self.row("focus_topic", "Leak repair", "not on the page"),  # quote_not_found
            self.row("focus_topic", "Leak repair", "fix leaking pipes", url=ORIGIN + "/other"),  # source not sent
            self.row("brand_name", "Zeta Ltd", "Acme Plumbing | Emergency plumber"),  # value not in quote
            self.row("service_area", "   ", "West Yorkshire"),  # value invalid
            self.row("mystery", "x", "West Yorkshire"),  # unknown field
            {"field": "offer", "value": "x"},  # invalid row
            "not a row",
        ]
        kept, dropped = validate_proposals(rows, found, {"offer": "Pipe repair", "brand_aliases": []})
        self.assertEqual([(item["field"], item["value"]) for item in kept],
                         [("brand_name", "Acme Plumbing"), ("location", "Leeds"),
                          ("audience", "Homeowners in West Yorkshire")])
        self.assertEqual(dropped, {"invalid_row": 2, "unknown_field": 1, "source_not_in_evidence": 1,
                                   "quote_not_found": 1, "value_invalid": 1, "value_not_in_quote": 1,
                                   "duplicate": 1, "already_configured": 1})

    def test_existing_list_values_caps_and_empty_result(self):
        found = evidence(heading="Boilers Radiators Pipes Taps Sinks Showers Toilets Baths Drains Gutters")
        topics = ["Boilers", "Radiators", "Pipes", "Taps", "Sinks", "Showers", "Toilets", "Baths", "Drains"]
        rows = [self.row("focus_topic", topic, "Boilers Radiators Pipes Taps") for topic in topics]
        kept, dropped = validate_proposals(rows, found, {"seed_topics": ["boilers"]})
        self.assertEqual(len(kept), 8)
        self.assertEqual(dropped, {"already_configured": 1})
        kept, dropped = validate_proposals([], found)
        self.assertEqual((kept, dropped), ([], {}))
        # Three text proposals at most per text field; the fourth is over the cap.
        texts = [self.row("offer", f"Offer {number}", "Boilers Radiators") for number in range(4)]
        kept, dropped = validate_proposals(texts, found)
        self.assertEqual((len(kept), dropped), (3, {"over_field_cap": 1}))


class BrandProfileEvidenceTests(TestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("brand@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Brand org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Brand project",
                                      canonical_origin=ORIGIN)

    def crawl(self, project, pages, *, status=JobStatus.SUCCEEDED, actor=None):
        limit = max(5, len(pages))
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
                                    handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"],
                                                                          "page_limit": limit},
                                    config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, status):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=limit,
                                      pages_attempted=len(pages), pages_observed=len(pages),
                                      completed_at=timezone.now())
        for path, fields in pages:
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=project.canonical_origin + path,
                                             final_url=project.canonical_origin + path,
                                             **{"status_code": 200, **fields})
        return job

    def test_evidence_is_deterministic_bounded_and_skips_unusable_pages(self):
        job = self.crawl(self.project, [
            ("/b", {"title": "Beta", "headings": [{"level": "h1", "text": "Beta  heading"}]}),
            ("/a", {"title": "Acme", "meta_description": "We repair boilers.",
                    "headings": [{"level": "h1", "text": "Acme"}, {"level": "h2", "text": "Boiler repair"}],
                    "structured_data": [{"@type": "Organization", "name": "Acme Ltd", "url": "https://x.example/",
                                         "address": {"addressLocality": "Leeds"}}]}),
            ("/gone", {"title": "Gone", "status_code": 404}),
            ("/failed", {"title": "Failed", "error_category": "timeout"}),
            ("/empty", {}),
        ])
        first = build_evidence(self.project, job.pk)
        second = build_evidence(self.project, job.pk)
        self.assertEqual(first, second)
        self.assertEqual([page["url"] for page in first["pages"]], [ORIGIN + "/a", ORIGIN + "/b"])
        self.assertEqual(first["pages"][0]["segments"], [
            {"kind": "title", "text": "Acme"}, {"kind": "meta_description", "text": "We repair boilers."},
            {"kind": "heading", "text": "Boiler repair"}, {"kind": "structured_data", "text": "Organization"},
            {"kind": "structured_data", "text": "Leeds"}, {"kind": "structured_data", "text": "Acme Ltd"}])
        self.assertEqual(first["pages"][1]["segments"][1], {"kind": "heading", "text": "Beta heading"})
        self.assertEqual((first["pages_without_text"], first["truncated"], first["crawl_state"], first["method"]),
                         (1, False, JobStatus.SUCCEEDED, METHOD))
        self.assertRegex(first["digest"], r"^[0-9a-f]{64}$")
        self.crawl(self.project, [("/c", {"title": "Changed"})])  # another crawl never changes this digest
        self.assertEqual(build_evidence(self.project, job.pk)["digest"], first["digest"])

    def test_page_and_byte_caps_set_truncated(self):
        many = [(f"/p{number:02d}", {"title": f"Page {number}"}) for number in range(MAX_PAGES + 2)]
        job = self.crawl(self.project, many)
        result = build_evidence(self.project, job.pk)
        self.assertEqual((len(result["pages"]), result["truncated"]), (MAX_PAGES, True))
        long = [("/long", {"title": "T" * 300, "headings": [
            {"level": "h2", "text": f"{number:03d}" + "h" * 290} for number in range(30)]})]
        big = build_evidence(self.project, self.crawl(self.project, long).pk)
        self.assertTrue(big["truncated"])
        self.assertLessEqual(big["bytes"], MAX_PAGE_BYTES)

    def test_path_scope_filters_pages_and_foreign_or_non_crawl_jobs_are_denied(self):
        job = self.crawl(self.project, [("/blog/post", {"title": "Post"}), ("/shop", {"title": "Shop"})])
        ProjectConfiguration.objects.update_or_create(project=self.project,
                                                      defaults={"scope_mode": "path", "scope_path": "/blog"})
        scoped = build_evidence(self.project, job.pk)
        self.assertEqual([page["url"] for page in scoped["pages"]], [ORIGIN + "/blog/post"])
        self.assertEqual(scoped["pages_outside_scope"], 1)
        stranger = get_user_model().objects.create_user("brand-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other = create_project(organization=create_organization(user=stranger, name="Other org"), user=stranger,
                               name="Other", canonical_origin="https://other-brand.example.com")
        foreign = self.crawl(other, [("/", {"title": "Foreign"})], actor=stranger)
        with self.assertRaises(PermissionDenied):
            build_evidence(self.project, foreign.pk)
        failed = self.crawl(self.project, [("/", {"title": "Failed"})], status=JobStatus.FAILED)
        with self.assertRaises(PermissionDenied):
            build_evidence(self.project, failed.pk)
        with self.assertRaises(PermissionDenied):
            build_evidence(self.project, 999999)
