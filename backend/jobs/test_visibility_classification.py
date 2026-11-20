from io import BytesIO
import json
from zipfile import ZipFile

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Organization, OrganizationMembership
from . import test_visibility_prompts as prompt_fixtures
from .models import AIVisibilityPromptClassification, JobRun
from .visibility_classification import METHOD, classify_prompt, prompt_classifications, prompt_digest
from .visibility_prompts import review_prompt_set


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class PromptClassificationTests(TransactionTestCase):
    fixture_project = prompt_fixtures.VisibilityPromptTests.fixture_project

    def setUp(self):
        prompt_fixtures.VisibilityPromptTests.setUp(self)
        self.prompt_set = review_prompt_set(project=self.project, actor=self.owner, **self.data)

    def classify(self, key="class-neutral-1", expected_revision=0, **changes):
        data = {"project": self.project, "actor": self.owner, "set_id": self.prompt_set.set_id, "request_key": key,
            "prompt_key": "neutral-service", "expected_revision": expected_revision, "intent": "commercial",
            "funnel_stage": "consideration", "note": " Buyer compares options. "}
        return classify_prompt(**{**data, **changes})

    def test_tags_are_human_revisions_idempotent_stale_guarded_and_bound_to_exact_text(self):
        report = prompt_classifications(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id)
        self.assertEqual([(row["state"], row["latest"], row["expected_revision"]) for row in report["prompts"]],
            [("unclassified", None, 0), ("unclassified", None, 0)])
        self.assertEqual(report["prompts"][0]["cluster_intent"],
            {"intent": "commercial", "intent_review_id": self.mapping.pk, "source": "human_intent_cluster_review"})
        first, created = self.classify()
        self.assertTrue(created)
        self.assertEqual((first.revision, first.method_version, first.origin, first.source_job_id, first.note),
            (1, METHOD, "human", None, "Buyer compares options."))
        self.assertEqual(first.prompt_sha256, prompt_digest(self.prompts[0]["text"]))
        self.assertEqual(self.classify(), (first, False))
        with self.assertRaises(ValidationError): first.save()
        with self.assertRaises(ValidationError): self.classify(intent="commercial", funnel_stage="decision")  # same key, other decision
        for changes in ({"intent": "buying"}, {"funnel_stage": "purchase"}, {"prompt_key": "missing-prompt"},
                        {"note": "x" * 501}, {"expected_revision": True}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.classify("class-invalid-1", **changes)
        corrected, _ = self.classify("class-neutral-2", expected_revision=1, intent="informational", funnel_stage="awareness", note="")
        self.assertEqual(corrected.revision, 2)
        with self.assertRaises(ValidationError): self.classify("class-stale-1", expected_revision=1)
        with self.assertRaises(PermissionDenied):
            classify_prompt(project=self.foreign_project, actor=self.other, set_id=self.prompt_set.set_id, request_key="class-foreign-1",
                prompt_key="neutral-service", expected_revision=0, intent="commercial", funnel_stage="decision")
        # AI provenance needs a succeeded proposal job of this revision (C05.3b2); any other job is rejected.
        job = JobRun.objects.create(organization=self.project.organization, project=self.project, actor=self.owner,
            handler="crawl_site", input_snapshot={"seeds": [self.project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        with self.assertRaises(ValidationError):
            AIVisibilityPromptClassification(project=self.project, prompt_set=self.prompt_set, set_id=self.prompt_set.set_id,
                prompt_key="branded-service", prompt_sha256=prompt_digest(self.prompts[1]["text"]), actor=self.owner,
                request_key="class-ai-origin", revision=1, method_version=METHOD, intent="navigational",
                funnel_stage="decision", origin="ai_accepted", source_job=job).save()
        self.classify("class-branded-1", prompt_key="branded-service", intent="navigational", funnel_stage="decision")
        # A new revision changes the neutral text: its old tag is shown as text_changed, never applied.
        changed = [{**self.prompts[0], "text": "Which checks matter when choosing a service provider in Turkey?"}, self.prompts[1]]
        revised = review_prompt_set(project=self.project, actor=self.owner, **{**self.data, "request_key": "prompt-review-2",
            "set_id": self.prompt_set.set_id, "expected_revision": 1, "prompts": changed})
        report = prompt_classifications(project=self.project, actor=self.owner, set_id=self.prompt_set.set_id)
        self.assertEqual(report["prompt_set_id"], revised.pk)
        neutral, branded = report["prompts"]
        self.assertEqual((neutral["state"], neutral["latest"]["intent"], neutral["expected_revision"]), ("text_changed", "informational", 2))
        self.assertEqual((branded["state"], branded["latest"]["funnel_stage"], branded["latest"]["actor"]), ("classified", "decision", "you"))
        # Older revisions cannot be classified directly; the next correction binds the new text.
        with self.assertRaises(ValidationError):
            AIVisibilityPromptClassification(project=self.project, prompt_set=self.prompt_set, set_id=self.prompt_set.set_id,
                prompt_key="branded-service", prompt_sha256=prompt_digest(self.prompts[1]["text"]), actor=self.owner,
                request_key="class-old-revision", revision=2, method_version=METHOD, intent="navigational", funnel_stage="decision").save()
        rebound, _ = self.classify("class-neutral-3", expected_revision=2)
        self.assertEqual((rebound.prompt_set_id, rebound.prompt_sha256), (revised.pk, prompt_digest(changed[0]["text"])))
        self.assertEqual(prompt_classifications(project=self.project, actor=self.owner,
            set_id=self.prompt_set.set_id)["prompts"][0]["state"], "classified")

    def test_api_viewer_reads_cannot_write_foreign_and_outsider_are_hidden(self):
        path = (f"/api/organizations/{self.project.organization_id}/projects/{self.project.pk}"
                f"/visibility-prompts/{self.prompt_set.set_id}/classifications/")
        browser = Client(enforce_csrf_checks=True)
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        browser.force_login(self.owner)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers = {"secure": True, "HTTP_X_CSRFTOKEN": browser.cookies["csrftoken"].value, "HTTP_REFERER": "https://testserver/"}
        data = {"request_key": "browser-class-1", "prompt_key": "neutral-service", "expected_revision": 0,
            "intent": "commercial", "funnel_stage": "consideration"}
        response = browser.post(path, json.dumps(data), content_type="application/json", **headers)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertEqual((response.json()["prompts"][0]["state"], response.json()["prompts"][0]["latest"]["note"]), ("classified", ""))
        self.assertEqual(browser.post(path, json.dumps(data), content_type="application/json", **headers).status_code, 200)
        stale = {**data, "request_key": "browser-class-2"}
        self.assertEqual(browser.post(path, json.dumps(stale), content_type="application/json", **headers).status_code, 409)
        foreign_set = review_prompt_set(project=self.foreign_project, actor=self.other,
            **{**self.data, "request_key": "foreign-prompt-review", "prompts": [{**self.prompts[0], "intent_review_id": self.foreign_mapping.pk}]})
        foreign_path = path.replace(str(self.prompt_set.set_id), str(foreign_set.set_id))
        self.assertEqual(browser.get(foreign_path).status_code, 404)
        self.assertEqual(browser.post(foreign_path, json.dumps({**data, "request_key": "browser-class-3"}),
            content_type="application/json", **headers).status_code, 404)
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        browser.force_login(self.other)
        browser.get("/_allauth/browser/v1/auth/session", secure=True)
        headers["HTTP_X_CSRFTOKEN"] = browser.cookies["csrftoken"].value
        viewed = browser.get(path)
        self.assertEqual(viewed.status_code, 200)
        self.assertEqual(viewed.json()["prompts"][0]["latest"]["actor"], "another_member")
        self.assertEqual(browser.post(path, json.dumps({**data, "request_key": "browser-class-4", "expected_revision": 1}),
            content_type="application/json", **headers).status_code, 403)
        self.assertEqual(AIVisibilityPromptClassification.objects.count(), 1)

    def test_export_and_deletion_with_the_project_keep_foreign_rows(self):
        from tenancy.customer_export import complete_bounded_customer_archive
        from tenancy.deletion import delete_customer_database_records, prepare_customer_data_deletion, sweep_customer_artifact_versions
        row, _ = self.classify()
        foreign_set = review_prompt_set(project=self.foreign_project, actor=self.other,
            **{**self.data, "request_key": "foreign-prompt-review", "prompts": [{**self.prompts[0], "intent_review_id": self.foreign_mapping.pk}]})
        foreign, _ = classify_prompt(project=self.foreign_project, actor=self.other, set_id=foreign_set.set_id,
            request_key="foreign-class-1", prompt_key="neutral-service", expected_revision=0, intent="local", funnel_stage="awareness")
        archive = complete_bounded_customer_archive(organization=self.project.organization, actor=self.owner)
        with ZipFile(BytesIO(archive)) as zipped:
            records = json.loads(zipped.read("records/jobs/AIVisibilityPromptClassification.json"))
        self.assertEqual([(record["id"], record["intent"], "request_key" in record) for record in records], [(row.pk, "commercial", False)])
        Organization.objects.filter(pk=self.project.organization_id).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.project.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(AIVisibilityPromptClassification.objects.filter(pk=row.pk).exists())
        self.assertTrue(AIVisibilityPromptClassification.objects.filter(pk=foreign.pk).exists())
