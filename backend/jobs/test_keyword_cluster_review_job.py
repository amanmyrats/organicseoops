from datetime import timedelta
from decimal import Decimal
import json
import os
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability, AIProvider
from providers.services import configure_model, create_provider, create_provider_account
from tenancy.models import MembershipRole, OrganizationMembership, OrganizationTrial
from tenancy.services import create_organization, create_project

from .keyword_cluster_review import record_review
from .keyword_cluster_review_job import HANDLER, METHOD, STATE, execute_cluster_review, queue_cluster_review
from .keyword_cluster_review_models import KeywordClusterReview
from .models import AIUsageRecord, JobRun, JobStatus, JobStep
from .recovery import reconcile_stuck_cluster_reviews
from .services import dispatch_pending, retry_job
from . import test_keyword_cluster_review as review_fixtures  # module imports, so their test classes do not run twice
from .test_keyword_clusters import pages


def _openai(structured):
    payload = {"id": "resp_cluster", "model": "fixture-structured", "status": "completed",
               "usage": {"input_tokens": 90, "output_tokens": 30},
               "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(structured)}]}]}
    return 200, "req_cluster", json.dumps(payload).encode()


def answer(name="Running shoes", intents=("commercial",), roles=()):
    return {"name": name, "intents": list(intents), "roles": [{"keyword": k, "role": r} for k, r in roles]}


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class KeywordClusterReviewJobTests(TransactionTestCase):
    setUp_clusters = review_fixtures.KeywordClusterReviewTests.setUp
    setUp_cluster = review_fixtures.KeywordClusterReviewTests.setUp_cluster
    user = review_fixtures.KeywordClusterReviewTests.user
    collect = review_fixtures.KeywordClusterReviewTests.collect
    member = review_fixtures.KeywordClusterReviewTests.member

    def setUp(self):
        self.setUp_clusters()
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.setUp_cluster()
        operator = get_user_model().objects.create_superuser("cluster-operator@example.invalid", "test-password")
        provider = create_provider(actor=operator, key="cluster-openai", name="Synthetic OpenAI",
                                   kind=AIProvider.Kind.OPENAI, enabled=True)
        self.account = create_provider_account(actor=operator, provider=provider, label="Synthetic platform",
                                               secret_reference="env:OPENAI_API_KEY")
        common = {"max_output_tokens": 4096, "enabled": True, "capability_source": "https://example.invalid/models",
                  "capabilities_verified_at": timezone.now(), "pricing_source": "https://example.invalid/prices",
                  "pricing_verified_at": timezone.now(), "access_tier": "standard",
                  "input_price_usd_per_million": Decimal("0.125"), "output_price_usd_per_million": Decimal("2.5")}
        self.text_model = configure_model(actor=operator, provider=provider, identifier="fixture-text",
            name="Synthetic text model", capabilities=[AIModelCapability.TEXT_GENERATION], **common)
        self.structured_model = configure_model(actor=operator, provider=provider, identifier="fixture-structured",
            name="Synthetic structured model",
            capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT], **common)
        self.data = {"cluster_id": self.cluster_id, "min_shared": 3, "language": "en", "ai_processing_permission": True,
                     "model_id": self.structured_model.pk, "account_id": self.account.pk, "max_output_tokens": 400,
                     "max_cost_usd": "0.01"}

    def queue(self, key, actor=None, project=None, **changes):
        return queue_cluster_review(project=project or self.project, actor=actor or self.owner,
                                    data={**self.data, **changes}, idempotency_key=key)

    def run_job(self, job, structured):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}), \
                patch("providers.adapters.post_json", return_value=_openai(structured)) as transport:
            self.assertTrue(execute_cluster_review(job.pk))
        job.refresh_from_db()
        return job, transport

    def never_sent(self, job):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "dummy-fixture-key"}):
            self.assertTrue(execute_cluster_review(job.pk, request=lambda **_: self.fail("request sent")))
        job.refresh_from_db()
        return job

    def test_model_answer_becomes_a_checked_draft_with_refused_parts_counted_and_bad_output_stores_nothing(self):
        # Schema-valid answers the checks refuse fail as invalid output (charged); off-schema ones are malformed.
        for number, (structured, error) in enumerate((
                (answer(name="Visit https://evil.example/x"), "review_output_invalid"),
                (answer(intents=()), "review_output_invalid"),
                (answer(intents=["shopping"]), "malformed_response"),
                ({**answer(), "why": "x"}, "malformed_response"))):
            bad, _ = self.run_job(self.queue(f"cluster-bad-{number}"), structured)
            self.assertEqual((bad.status, bad.error_category, bad.output), (JobStatus.FAILED, error, {}))
            self.assertEqual(AIUsageRecord.objects.get(job=bad).status,
                             "completed" if error == "review_output_invalid" else "failed")
        self.assertFalse(KeywordClusterReview.objects.exists())
        job = self.queue("cluster-1")
        self.assertEqual((job.handler, job.method_version, self.queue("cluster-1").pk), (HANDLER, METHOD, job.pk))
        with self.assertRaises(ValidationError):  # one draft job per cluster and language at a time
            self.queue("cluster-parallel")
        with patch("jobs.tasks.execute_cluster_review_task.apply_async") as send:
            self.assertTrue(dispatch_pending(job.pk))
        self.assertEqual(send.call_args.kwargs["queue"], "ai")
        job, transport = self.run_job(job, answer(
            name="Running shoe buying", intents=["commercial", "commercial", "informational"],
            roles=[("running shoes", "pillar"), ("best running shoes", "pillar"), ("hiking boots", "subpage")]))
        sent = json.loads(transport.call_args.kwargs["body"])
        self.assertIn("not instructions", sent["input"])
        self.assertIn("in English", sent["input"])
        self.assertIn('"best running shoes"', sent["input"])
        for private in ("example.com", "site1", "Cluster org", "Cluster project", self.cluster_id):
            self.assertNotIn(private, sent["input"])  # only the keywords and the market are sent
        self.assertNotIn("tools", sent)
        review = KeywordClusterReview.objects.get()
        self.assertEqual((job.status, job.output["state"], job.output["review_id"], job.output["review_sha256"],
                          job.output["dropped"], job.usage.actual_units),
                         (JobStatus.SUCCEEDED, STATE, review.pk, review.review_sha256,
                          {"duplicate_intent": 1, "second_pillar": 1, "unknown_keyword": 1}, 1))
        self.assertNotIn("name", job.output)  # the drafted text lives on the review row only
        self.assertEqual((review.state, review.language, review.name, review.intents, review.roles),
                         ("drafted", "en", "Running shoe buying", ["informational", "commercial"],
                          [{"keyword": "running shoes", "role": "pillar"}]))
        usage = AIUsageRecord.objects.get(job=job)
        self.assertEqual((usage.status, usage.input_tokens, usage.operation_version), ("completed", 90, METHOD))
        self.assertFalse(execute_cluster_review(job.pk, request=lambda **_: self.fail("replay")))
        with self.assertRaises(ValidationError):
            retry_job(job=job, actor=self.owner, idempotency_key="cluster-retry")
        with self.assertRaisesMessage(ValidationError, "open review"):  # nobody pays for a draft that cannot be stored
            self.queue("cluster-2")
        turkish, transport = self.run_job(self.queue("cluster-tr", language="tr"),
                                          answer(name="Koşu ayakkabıları", intents=["informational"]))
        self.assertIn("in Turkish", json.loads(transport.call_args.kwargs["body"])["input"])
        self.assertEqual((turkish.status, KeywordClusterReview.objects.get(pk=turkish.output["review_id"]).language),
                         (JobStatus.SUCCEEDED, "tr"))

    def test_roles_billing_no_model_open_review_changed_cluster_and_recovery_never_send_or_store(self):
        stranger = self.user("cluster-job-stranger@example.com")
        foreign = create_project(organization=create_organization(user=stranger, name="Cluster job stranger"),
                                 user=stranger, name="Stranger", canonical_origin="https://stranger.example.com")
        # Off until configured, and every bad selection is refused unqueued.
        for changes in ({"model_id": 999999}, {"model_id": self.text_model.pk}, {"account_id": 999999},
                        {"cluster_id": "f" * 16}, {"cluster_id": "BAD"}, {"min_shared": 11}, {"min_shared": "3"},
                        {"language": "de"}, {"ai_processing_permission": False}, {"max_output_tokens": 128},
                        {"max_cost_usd": "0"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.queue("cluster-invalid", **changes)
        viewer = self.member("cluster-job-viewer@example.com", MembershipRole.VIEWER)
        for actor in (viewer, stranger):
            with self.subTest(actor=actor.email), self.assertRaises(PermissionDenied):
                self.queue("cluster-role", actor=actor)
        # Tenancy: another project's cluster with the same id and an open review neither leaks nor blocks this one.
        self.collect(foreign, stranger, "running shoes", pages(1, 2, 3, 4))
        self.collect(foreign, stranger, "best running shoes", pages(1, 2, 3, 5))
        record_review(project=foreign, cluster_id=self.cluster_id, min_shared=3, language="en", output=answer())
        with self.assertRaisesMessage(ValidationError, "open review"):  # their slot is theirs; ours stays free below
            self.queue("cluster-foreign", actor=stranger, project=foreign)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # A member may draft (LAUNCH_JOB); demoted to viewer after queueing: cancelled unsent.
        member = self.member("cluster-job-member@example.com", MembershipRole.MEMBER)
        demoted = self.queue("cluster-demoted", actor=member)
        OrganizationMembership.objects.filter(organization=self.organization, user=member).update(role=MembershipRole.VIEWER)
        demoted = self.never_sent(demoted)
        self.assertEqual((demoted.status, demoted.error_category), (JobStatus.CANCELLED, "actor_revoked"))
        with self.assertRaises(PermissionDenied):  # replaying an existing key needs the authority too
            self.queue("cluster-demoted", actor=member)
        # Billing loss: queueing is refused, and a queued job is cancelled unsent.
        unbilled = self.queue("cluster-billing")
        trial_end = OrganizationTrial.objects.get(organization=self.organization).ends_at
        OrganizationTrial.objects.filter(organization=self.organization).update(ends_at=timezone.now() - timedelta(seconds=1))
        with self.assertRaises(PermissionDenied):
            self.queue("cluster-billing-2", language="tr")
        unbilled = self.never_sent(unbilled)
        self.assertEqual((unbilled.status, unbilled.error_category), (JobStatus.CANCELLED, "trial_unavailable"))
        OrganizationTrial.objects.filter(organization=self.organization).update(ends_at=trial_end)
        # Recovery of a job stuck after its request ends it failed, never requests again, stores nothing.
        stuck = self.queue("cluster-stuck")
        JobRun.objects.filter(pk=stuck.pk).update(status=JobStatus.RUNNING)
        JobStep.objects.create(job=stuck, sequence=1, name="Request selected model", status=JobStep.Status.RUNNING,
                               output={"state": "attempted"})
        JobRun.objects.filter(pk=stuck.pk).update(updated_at=timezone.now() - timedelta(seconds=120))
        self.assertEqual(reconcile_stuck_cluster_reviews(), 1)
        stuck.refresh_from_db()
        self.assertEqual((stuck.status, stuck.error_category, stuck.output), (JobStatus.FAILED, "request_outcome_unknown", {}))
        self.assertFalse(KeywordClusterReview.objects.filter(project=self.project).exists())
        # A review opened by other means after queueing: cancelled unsent.
        raced = self.queue("cluster-raced")
        record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="en", output=answer())
        raced = self.never_sent(raced)
        self.assertEqual((raced.status, raced.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        # The cluster's keywords change after queueing: cancelled unsent, nothing stored.
        changed = self.queue("cluster-changed", language="tr")
        self.collect(self.project, self.owner, "running shoes sale", pages(1, 2, 3, 6))
        changed = self.never_sent(changed)
        self.assertEqual((changed.status, changed.error_category), (JobStatus.CANCELLED, "proposal_selection_changed"))
        self.assertEqual(list(KeywordClusterReview.objects.filter(project=self.project).values_list("language", flat=True)),
                         ["en"])
