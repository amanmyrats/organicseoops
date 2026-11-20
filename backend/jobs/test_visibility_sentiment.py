from hashlib import sha256
from io import BytesIO
import json
from unittest.mock import patch
from zipfile import ZipFile

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import update_project_configuration
from . import test_visibility_entities as entity_fixtures
from .models import AIVisibilityAnswerSentiment, JobRun
from .visibility_classification import METHOD, classify_prompt, prompt_digest
from .visibility_classification_rates import net_sentiment, prompt_tags
from .visibility_entities import review_answer, sample_rates
from .visibility_sentiment import answer_sentiments, review_sentiment

ANSWER = "Synthetic Brand is affordable. Competitor Alpha offers slow support."
COMPETITOR = "competitor.example.invalid"


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class AnswerSentimentTests(TransactionTestCase):
    fixture_project = entity_fixtures.VisibilityEntityTests.fixture_project
    queue = entity_fixtures.VisibilityEntityTests.queue
    execute = entity_fixtures.VisibilityEntityTests.execute
    sample = entity_fixtures.VisibilityEntityTests.sample

    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        entity_fixtures.fixture(self)
        self.job = self.sample(ANSWER)
        support = ANSWER.index("Competitor")
        self.price = {"aspect": "price_value", "entity": "project_brand", "polarity": "positive", "start": 0, "end": support - 1}
        self.support = {"aspect": "customer_support", "entity": COMPETITOR, "polarity": "negative", "start": support,
                        "end": len(ANSWER)}

    def sentiment(self, key="sentiment-review-1", expected_revision=0, **changes):
        data = {"project": self.project, "actor": self.owner, "job_id": self.job.pk, "request_key": key,
            "expected_revision": expected_revision, "rows": [self.support, self.price], "note": " Read the whole answer. "}
        return review_sentiment(**{**data, **changes})

    def test_reviews_are_exact_spans_idempotent_stale_guarded_snapshotted_and_human_only(self):
        report = answer_sentiments(project=self.project, actor=self.owner, job_id=self.job.pk)
        self.assertEqual((report["state"], report["expected_revision"], report["latest"], report["entities"]),
            ("unreviewed", 0, None, ["project_brand", COMPETITOR]))
        first, created = self.sentiment()
        self.assertTrue(created)
        # Rows are stored in answer order whatever order the client sent.
        self.assertEqual((first.revision, first.method_version, first.origin, first.source_job_id, first.note, first.rows),
            (1, METHOD, "human", None, "Read the whole answer.", [self.price, self.support]))
        self.assertEqual((first.answer_sha256, first.competitor_domains), (sha256(ANSWER.encode()).hexdigest(), [COMPETITOR]))
        self.assertEqual(self.sentiment(rows=[self.price, self.support]), (first, False))
        with self.assertRaises(ValidationError): first.save()
        with self.assertRaises(ValidationError): self.sentiment(rows=[self.price])  # same key, other decision
        for changes in ({"rows": [{**self.price, "aspect": "taste"}]}, {"rows": [{**self.price, "polarity": "angry"}]},
                        {"rows": [{**self.price, "entity": "other.example.invalid"}]},
                        {"rows": [{**self.price, "end": len(ANSWER) + 1}]}, {"rows": [{**self.price, "start": True}]},
                        {"rows": [{**self.price, "start": self.price["end"], "end": self.price["end"] + 1}]},  # blank span
                        {"rows": [self.price, {**self.price, "polarity": "negative", "start": self.support["start"],
                                                "end": self.support["end"]}]},  # second row for the same aspect and entity
                        {"rows": [{**self.price, "quote": "Synthetic Brand"}]}, {"rows": {"aspect": "overall"}},
                        {"note": "x" * 501}, {"expected_revision": True}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.sentiment("sentiment-invalid-1", **changes)
        # An empty correction records "no aspect sentiment"; it is a reviewed answer, not an unreviewed one.
        corrected, _ = self.sentiment("sentiment-review-2", expected_revision=1, rows=[], note="")
        self.assertEqual((corrected.revision, corrected.rows), (2, []))
        with self.assertRaises(ValidationError): self.sentiment("sentiment-stale-1", expected_revision=1)
        with self.assertRaises(PermissionDenied):
            review_sentiment(project=self.foreign_project, actor=self.other, job_id=self.job.pk,
                request_key="sentiment-foreign-1", expected_revision=0, rows=[])
        crawl = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="crawl_site", input_snapshot={"seeds": [self.project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        with self.assertRaises(PermissionDenied):
            self.sentiment("sentiment-crawl-1", job_id=crawl.pk)
        with self.assertRaises(ValidationError):  # AI provenance needs a real proposal job (C05.3d2), never a crawl
            AIVisibilityAnswerSentiment(project=self.project, job=self.job, answer_sha256=first.answer_sha256,
                competitor_domains=[COMPETITOR], rows=[], actor=self.owner, request_key="sentiment-ai-origin", revision=3,
                method_version=METHOD, origin="ai_accepted", source_job=crawl).save()
        uncollected = self.sample("Synthetic Brand is fine.", "uncollected-sample")
        JobRun.objects.filter(pk=uncollected.pk).update(output={**uncollected.output, "collection_eligible": False})
        with self.assertRaises(ValidationError):
            self.sentiment("sentiment-uncollected-1", job_id=uncollected.pk, rows=[])
        # Removing the competitor later keeps earlier rows valid (snapshotted) but a new row cannot name it.
        update_project_configuration(project=self.project, user=self.owner, expected_revision=2, changes={"competitor_origins": []})
        report = answer_sentiments(project=self.project, actor=self.owner, job_id=self.job.pk)
        self.assertEqual((report["state"], report["expected_revision"], report["entities"]), ("reviewed", 2, ["project_brand"]))
        self.assertEqual([(row["revision"], row["valid"], row["actor"]) for row in report["history"]], [(2, True, "you"), (1, True, "you")])
        self.assertEqual([row["quote"] for row in report["history"][1]["rows"]],
            ["Synthetic Brand is affordable.", "Competitor Alpha offers slow support."])
        with self.assertRaises(ValidationError):
            self.sentiment("sentiment-review-3", expected_revision=2)
        third, _ = self.sentiment("sentiment-review-4", expected_revision=2, rows=[{**self.price, "polarity": "mixed"}])
        self.assertEqual((third.revision, third.competitor_domains), (3, []))

    def test_api_viewer_reads_approver_writes_and_outsider_foreign_and_non_sample_are_hidden(self):
        path = f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}/visibility-samples/{self.job.pk}/sentiment/"
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        data = {"request_key": "browser-sentiment-1", "expected_revision": 0, "rows": [self.price]}
        response = browser.post(path, json.dumps(data), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertEqual((response.json()["state"], response.json()["latest"]["rows"][0]["quote"], response.json()["latest"]["note"]),
            ("reviewed", "Synthetic Brand is affordable.", ""))
        self.assertEqual(browser.post(path, json.dumps(data), content_type="application/json", **headers).status_code, 200)
        stale = {**data, "request_key": "browser-sentiment-2"}
        self.assertEqual(browser.post(path, json.dumps(stale), content_type="application/json", **headers).status_code, 409)
        foreign_path = path.replace(f"/projects/{self.project.pk}/", f"/projects/{self.foreign_project.pk}/")
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        crawl = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="crawl_site", input_snapshot={"seeds": [self.project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        self.assertEqual(browser.get(path.replace(f"/{self.job.pk}/", f"/{crawl.pk}/")).status_code, 404)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual(viewed.status_code, 200)
        self.assertEqual(viewed.json()["latest"]["actor"], "another_member")
        self.assertEqual(browser.post(path, json.dumps({**data, "request_key": "browser-sentiment-3", "expected_revision": 1}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(AIVisibilityAnswerSentiment.objects.count(), 1)

    def test_export_and_deletion_with_the_project_keep_foreign_projects(self):
        from tenancy.customer_export import complete_bounded_customer_archive
        from tenancy.deletion import delete_customer_database_records, prepare_customer_data_deletion, sweep_customer_artifact_versions
        row, _ = self.sentiment()
        archive = complete_bounded_customer_archive(organization=self.project.organization, actor=self.owner)
        with ZipFile(BytesIO(archive)) as zipped:
            records = json.loads(zipped.read("records/jobs/AIVisibilityAnswerSentiment.json"))
        self.assertEqual([(record["id"], len(record["rows"]), "request_key" in record) for record in records], [(row.pk, 2, False)])
        Organization.objects.filter(pk=self.project.organization_id).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.project.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(AIVisibilityAnswerSentiment.objects.filter(pk=row.pk).exists())
        self.assertFalse(JobRun.objects.filter(pk=self.job.pk).exists())
        self.assertTrue(type(self.foreign_project).objects.filter(pk=self.foreign_project.pk).exists())

    review = entity_fixtures.VisibilityEntityTests.review

    def test_rate_groups_serve_prompt_tags_and_net_sentiment_of_eligible_latest_reviews(self):
        self.review(self.job)
        self.sentiment()
        self.sentiment("sentiment-review-2", expected_revision=1, rows=[{**self.price, "polarity": "negative"}])  # correction wins
        empty = self.sample("Synthetic Brand is listed.", "rates-empty")
        self.review(empty)
        self.sentiment("sentiment-empty-1", job_id=empty.pk, rows=[])  # reviewed, no aspect sentiment
        self.review(self.sample("Synthetic Brand is listed again.", "rates-unreviewed"))  # eligible, no sentiment review
        uncertain = self.sample("Synthetic Brand is fine.", "rates-uncertain")
        first = self.review(uncertain)
        review_answer(project=self.project, actor=self.owner, job_id=uncertain.pk, request_key="rates-uncertain-review",
            expected_revision=1, expected_configuration_revision=2, matches=[{**row, "decision": "uncertain"} for row in first.matches],
            evaluated=True, review_note="Ambiguous reference; keep uncertainty.", factual_notes=[])
        self.sentiment("sentiment-uncertain-1", job_id=uncertain.pk, rows=[{**self.price, "end": 15, "polarity": "positive"}])
        prompt = self.job.config_snapshot["visibility"]["prompt"]
        classify_prompt(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id, request_key="rates-tag-1",
            prompt_key=prompt["key"], expected_revision=0, intent="commercial", funnel_stage="consideration")
        report = sample_rates(project=self.project, actor=self.owner, prompt_set_id=self.prompt_set.pk)
        self.assertEqual(len(report["groups"]), 1)
        self.assertEqual(report["classification_methodology"]["method"], "visibility-classification-rates-v1")
        classification = report["groups"][0]["classification"]
        self.assertEqual(classification["prompt_tags"]["prompts"], [{"prompt_key": prompt["key"], "prompt_kind": prompt["kind"],
            "prompt_sha256": sha256(prompt["text"].encode()).hexdigest(), "samples": 4, "eligible_samples": 3,
            "state": "classified", "intent": "commercial", "funnel_stage": "consideration", "origin": "human",
            "classification_id": classification["prompt_tags"]["prompts"][0]["classification_id"], "classification_revision": 1}])
        self.assertEqual(classification["prompt_tags"]["counts"]["human"], 1)
        sentiment = classification["sentiment"][prompt["kind"]]
        # The uncertain answer's sentiment review never counts; the unreviewed answer is not neutral.
        self.assertEqual({key: sentiment[key] for key in ("available", "reason", "eligible_samples", "reviewed_answers",
            "unreviewed_answers", "invalid_reviews", "origins", "rows_outside_group_competitors")},
            {"available": True, "reason": "", "eligible_samples": 3, "reviewed_answers": 2, "unreviewed_answers": 1,
             "invalid_reviews": 0, "origins": {"human": 2, "ai_accepted": 0, "ai_corrected": 0},
             "rows_outside_group_competitors": 0})
        self.assertEqual(sentiment["aspects"], [{"entity": "project_brand", "aspect": "price_value", "answers": 1,
            "positive": 0, "neutral": 0, "negative": 1, "mixed": 0, "net_percent": "-100.00"}])
        other = "branded" if prompt["kind"] == "neutral" else "neutral"
        self.assertEqual((classification["sentiment"][other]["available"], classification["sentiment"][other]["reason"]),
            (False, "no_eligible_samples"))


class ClassificationRatesTests(SimpleTestCase):
    def test_net_sentiment_formula_states_origins_and_out_of_group_competitors(self):
        def row(polarity, entity="project_brand", aspect="quality"):
            return {"aspect": aspect, "entity": entity, "polarity": polarity, "start": 0, "end": 1}
        answers = [("reviewed", "human", [row("positive"), row("negative", COMPETITOR, "overall")]),
                   ("reviewed", "ai_accepted", [row("negative"), row("positive", "gone.example.invalid")]),
                   ("reviewed", "ai_corrected", [row("negative")]), ("reviewed", "human", [row("mixed")]),
                   ("reviewed", "ai_accepted", []), ("unreviewed", None, []), ("invalid", None, [])]
        report = net_sentiment(answers, [COMPETITOR])
        self.assertEqual((report["available"], report["reason"], report["eligible_samples"], report["reviewed_answers"],
            report["unreviewed_answers"], report["invalid_reviews"], report["rows_outside_group_competitors"]),
            (True, "", 7, 5, 1, 1, 1))
        self.assertEqual(report["origins"], {"human": 2, "ai_accepted": 2, "ai_corrected": 1})
        # Net comes from counts, not from rounded percents: (1 - 2) / 4 answers with a quality row; mixed is denominator only.
        self.assertEqual([(item["entity"], item["aspect"], item["answers"], item["net_percent"]) for item in report["aspects"]],
            [("project_brand", "quality", 4, "-25.00"), (COMPETITOR, "overall", 1, "-100.00")])
        thirds = net_sentiment([("reviewed", "human", [row("positive")]), ("reviewed", "human", [row("negative")]),
                                ("reviewed", "human", [row("negative")])], [])
        self.assertEqual(thirds["aspects"][0]["net_percent"], "-33.33")
        for answers, reason in (([], "no_eligible_samples"), ([("unreviewed", None, []), ("invalid", None, [])], "no_sentiment_reviews")):
            report = net_sentiment(answers, [COMPETITOR])
            self.assertEqual((report["available"], report["reason"], report["aspects"]), (False, reason, []))
        empty = net_sentiment([("reviewed", "human", [])], [])
        self.assertEqual((empty["available"], empty["reason"], empty["aspects"]), (True, "no_aspect_sentiment", []))

    def test_prompt_tags_apply_only_to_the_exact_sampled_text(self):
        tag = {"id": 7, "revision": 2, "prompt_sha256": prompt_digest("Best tools?"), "intent": "commercial",
               "funnel_stage": "consideration", "origin": "ai_accepted"}
        prompts = {"b": {"kind": "neutral", "text": "Best tools now?", "samples": 2, "eligible_samples": 1},
                   "a": {"kind": "branded", "text": "Best tools?", "samples": 1, "eligible_samples": 1},
                   "c": {"kind": "neutral", "text": "Other", "samples": 1, "eligible_samples": 0}}
        report = prompt_tags(prompts, {"a": tag, "b": tag})
        self.assertEqual([(item["prompt_key"], item["state"], item["intent"], item["origin"], item["classification_id"])
            for item in report["prompts"]],
            [("a", "classified", "commercial", "ai_accepted", 7), ("b", "text_changed", None, None, 7),
             ("c", "unclassified", None, None, None)])
        self.assertEqual(report["counts"], {"human": 0, "ai_accepted": 1, "ai_corrected": 0, "text_changed": 1, "unclassified": 1})
