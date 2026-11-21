from datetime import timedelta
from decimal import Decimal
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from providers.services import _provider_cipher
from tenancy.models import MembershipRole, OrganizationMembership, ProjectConfiguration
from tenancy.services import create_organization, create_project, update_project_configuration
from .domain_metrics import HANDLER, METHOD, _attempt, _record, execute_metrics, queue_metrics, recover_metrics
from .models import JobRun, JobStatus, JobStep
from .serp import SerpCapacityError
from .serp_transport import SerpError
from .services import retry_job

OWN, RIVAL, SECOND = "https://owned.example.invalid", "https://competitor.example.invalid", "https://second.example.invalid"
HOSTS = ["owned.example.invalid", "competitor.example.invalid", "second.example.invalid"]


def payload(metric, targets, values, *, cost=0.02, echo=None, task_status=20000):
    field = "rank" if metric == "domain_rank" else "spam_score"
    items = [{"target": target, field: value, **({"type": "backlinks_bulk_spam_score"} if metric == "spam_score" else {})}
        for target, value in values.items()]
    data = echo or {"api": "backlinks", "function": "bulk_ranks" if metric == "domain_rank" else "bulk_spam_score",
        "targets": targets, **({"rank_scale": "one_hundred"} if metric == "domain_rank" else {})}
    return {"status_code": 20000, "cost": cost, "tasks": [{"id": "metric-task-1", "status_code": task_status, "data": data,
        "result": [{"items_count": len(items), "items": items}]}]}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class DomainMetricsTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("metrics@example.invalid", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Metrics org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Metrics project", canonical_origin=OWN)
        self.configuration = update_project_configuration(project=self.project, user=self.owner, expected_revision=0,
            changes={"competitor_origins": [RIVAL, SECOND]})
        self.config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:" + _provider_cipher().encrypt(json.dumps(["login", "secret"]).encode()).decode(),
            enabled=True, locations={"2840": "United States"}, languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.002"),
            monthly_exposure_usd=Decimal("1"), reviewed_until=timezone.now() + timedelta(days=10), maps_enabled=True,
            maps_price_per_request_usd=Decimal("0.002"), maps_reviewed_until=timezone.now() + timedelta(days=10),
            maps_review_reference="P3A12-maps-review", domain_metrics_enabled=True,
            domain_metrics_price_per_request_usd=Decimal("0.02"), domain_metrics_price_per_target_usd=Decimal("0.00003"),
            domain_metrics_reviewed_until=timezone.now() + timedelta(days=10), domain_metrics_review_reference="P3A12-metrics-review")
        self.data = {"targets": [{"scope": "project", "origin": OWN}, {"scope": "competitor", "origin": RIVAL},
            {"scope": "competitor", "origin": SECOND}], "max_cost_usd": "0.05", "acknowledge_paid_disclosure": True}

    def queue(self, key="metrics-request-1", **changes):
        with patch("jobs.tasks.collect_domain_metrics_task.apply_async"):
            return queue_metrics(**{**dict(project=self.project, actor=self.owner, data=self.data,
                revision=SerpConfiguration.objects.get(pk=self.config.pk).revision, request_key=key), **changes})

    def execute(self, job, ranks=None, spam=None):
        sent = []

        def transport(metric, respond):
            def call(targets, credentials, *, checkpoint, before_send):
                checkpoint(); before_send(); sent.append((metric, list(targets)))
                return respond(targets) if respond else payload(metric, targets, {targets[0]: 40, targets[1]: 12})
            return call
        with patch("jobs.domain_metrics.collect_bulk_ranks", side_effect=transport("domain_rank", ranks)), \
                patch("jobs.domain_metrics.collect_bulk_spam_score", side_effect=transport("spam_score", spam)):
            result = execute_metrics(job.pk)
        job.refresh_from_db()
        return result, sent

    def test_queue_reserves_the_run_exposure_and_two_units(self):
        job = self.queue()
        self.assertEqual((job.handler, job.method_version, job.status), (HANDLER, METHOD, JobStatus.QUEUED))
        self.assertEqual((job.config_snapshot["estimated_request_usd"], job.config_snapshot["estimated_total_usd"],
            job.config_snapshot["rank_scale"]), ("0.020090", "0.040180", "one_hundred"))
        self.assertEqual([proof["hostname"] for proof in job.config_snapshot["target_sources"]], HOSTS)
        self.assertEqual((job.usage.provider, job.usage.reserved_units), ("dataforseo_domain_metrics", 2))
        self.assertEqual(SerpConfiguration.objects.get(pk=self.config.pk).reserved_exposure_usd, Decimal("0.05"))
        self.assertEqual(self.queue().pk, job.pk)  # same key, same selection: no second reservation
        self.assertEqual(SerpConfiguration.objects.get(pk=self.config.pk).reserved_exposure_usd, Decimal("0.05"))
        with self.assertRaises(SerpCapacityError):
            self.queue(key="metrics-request-2")  # the shared DataForSEO slot is busy
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.CANCELLED)
        refused = {"underfunded": {"max_cost_usd": "0.04"}, "unacknowledged": {"acknowledge_paid_disclosure": False},
            "duplicate": {"targets": [{"scope": "competitor", "origin": RIVAL}, {"scope": "competitor", "origin": RIVAL}]},
            "unconfigured": {"targets": [{"scope": "competitor", "origin": "https://stranger.example.invalid"}]},
            "foreign_origin_as_project": {"targets": [{"scope": "project", "origin": RIVAL}]},
            "www": {"targets": [{"scope": "project", "origin": "https://www.owned.example.invalid"}]},
            "too_many": {"targets": [{"scope": "competitor", "origin": f"https://c{n}.example.invalid"} for n in range(26)]}}
        for name, change in refused.items():
            with self.subTest(name), self.assertRaises((ValidationError, PermissionDenied)):
                self.queue(key=f"metrics-refused-{name}", data={**self.data, **change})
        SerpConfiguration.objects.filter(pk=self.config.pk).update(domain_metrics_enabled=False)
        with self.assertRaises(ValidationError):
            self.queue(key="metrics-disabled-1")
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_full_run_sends_two_requests_and_keeps_unreported_targets_empty(self):
        job = self.queue()
        result, sent = self.execute(job)
        self.assertTrue(result)
        self.assertEqual(sent, [("domain_rank", HOSTS), ("spam_score", HOSTS)])
        self.assertEqual(job.status, JobStatus.SUCCEEDED)
        rows = {row["hostname"]: (row["domain_rank"], row["spam_score"]) for row in job.output["targets"]}
        self.assertEqual(rows, {HOSTS[0]: (40, 40), HOSTS[1]: (12, 12), HOSTS[2]: (None, None)})  # not reported is null, never 0
        self.assertEqual((job.output["rank_scale"], job.output["reported_cost_usd"], job.output["raw_response_retained"]),
            ("one_hundred", "0.04", False))
        self.assertEqual(job.output["requests"], {"domain_rank": "collected", "spam_score": "collected"})
        job.usage.refresh_from_db()
        self.assertEqual(job.usage.actual_units, 2)
        self.assertFalse(self.execute(job)[0])  # never a second run of the same job

    def test_reported_cost_over_the_estimate_stops_the_run_and_every_capability(self):
        job = self.queue()
        result, sent = self.execute(job, ranks=lambda targets: payload("domain_rank", targets, {targets[0]: 5}, cost=0.03))
        self.assertFalse(result)
        self.assertEqual(len(sent), 1)
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "reported_cost_exceeded_estimate"))
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertFalse(config.domain_metrics_enabled or config.maps_enabled or config.enabled or config.keyword_enabled)
        self.assertEqual(config.revision, self.config.revision + 1)

    def test_unknown_outcome_on_the_second_request_keeps_the_first_and_never_resends(self):
        job = self.queue()

        def spam(targets):
            raise SerpError("request_outcome_unknown")
        result, sent = self.execute(job, spam=spam)
        self.assertFalse(result)
        self.assertEqual(len(sent), 2)
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "request_outcome_unknown"))
        self.assertEqual([(row["domain_rank"], row["spam_score"]) for row in job.output["targets"]], [(40, None), (12, None), (None, None)])
        self.assertIsNone(job.output["reported_cost_usd"])
        self.assertEqual(job.steps.get(sequence=2).output["state"], "outcome_unknown")
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertEqual((config.domain_metrics_enabled, config.enabled), (False, True))  # only these runs stop
        with self.assertRaises(ValidationError):
            retry_job(job=job, actor=self.owner, idempotency_key="metrics-retry-1")

    def test_malformed_first_response_stops_before_the_second_request(self):
        for name, ranks in {"out_of_scale": lambda targets: payload("domain_rank", targets, {targets[0]: 400}),
                "echo": lambda targets: payload("domain_rank", targets, {}, echo={"targets": targets[:1], "rank_scale": "one_hundred"}),
                "stranger": lambda targets: payload("domain_rank", targets, {"stranger.example.invalid": 3})}.items():
            with self.subTest(name):
                JobRun.objects.filter(handler=HANDLER).update(status=JobStatus.CANCELLED)
                SerpConfiguration.objects.filter(pk=self.config.pk).update(domain_metrics_enabled=True)
                job = self.queue(key=f"metrics-malformed-{name}")
                result, sent = self.execute(job, ranks=ranks)
                self.assertFalse(result)
                self.assertEqual(len(sent), 1)
                self.assertEqual((job.status, job.error_category, job.output), (JobStatus.FAILED, "malformed_response", {}))
                self.assertEqual(job.steps.get().output["reported_cost_usd"], "0.02")

    def test_api_viewer_reads_manager_runs_removed_competitor_hides_only_its_values_and_other_tenants_get_404(self):
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/domain-metrics/"
        owner = Client(); owner.force_login(self.owner)
        command = {"command": "run", "run": self.data, "revision": self.config.revision, "request_key": "metrics-api-1"}
        with patch("jobs.tasks.collect_domain_metrics_task.apply_async"):
            response = owner.post(base, data=json.dumps(command), content_type="application/json")
        self.assertEqual(response.status_code, 202)
        job = JobRun.objects.get(pk=response.json()["job"]["id"])
        self.execute(job)
        listing = owner.get(base).json()
        self.assertEqual((listing["can_manage"], listing["capabilities"]["price_status"], listing["jobs"][0]["id"]),
            (True, "pending_confirmation", job.pk))
        self.assertEqual([row["hostname"] for row in listing["candidates"]], HOSTS)
        viewer_user = get_user_model().objects.create_user("metrics-viewer@example.invalid", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user, role=MembershipRole.VIEWER)
        viewer = Client(); viewer.force_login(viewer_user)
        self.assertEqual((viewer.get(base).json()["can_manage"], viewer.get(base).json()["candidates"]), (False, []))
        self.assertEqual(viewer.get(f"{base}jobs/{job.pk}/").status_code, 200)
        self.assertEqual(viewer.post(base, data=json.dumps({**command, "request_key": "metrics-api-2"}),
            content_type="application/json").status_code, 403)
        # The second competitor is removed from the project: only its row loses its values.
        ProjectConfiguration.objects.filter(pk=self.configuration.pk).update(competitor_origins=[RIVAL])
        detail = owner.get(f"{base}jobs/{job.pk}/").json()["job"]
        self.assertFalse(detail["source_current"])
        self.assertEqual([(row["domain_rank"], row["source_current"]) for row in detail["evidence"]["targets"]],
            [(40, True), (12, True), (None, False)])
        other_user = get_user_model().objects.create_user("metrics-other@example.invalid", password="test-password")
        EmailAddress.objects.create(user=other_user, email=other_user.email, verified=True, primary=True)
        other_org = create_organization(user=other_user, name="Other metrics org")
        other_project = create_project(organization=other_org, user=other_user, name="Other", canonical_origin="https://other.example.invalid")
        other = Client(); other.force_login(other_user)
        self.assertEqual(other.get(base).status_code, 404)
        self.assertEqual(other.get(f"{base}jobs/{job.pk}/").status_code, 404)
        self.assertEqual(other.get(f"/api/organizations/{other_org.pk}/projects/{other_project.pk}/domain-metrics/jobs/{job.pk}/").status_code, 404)
        self.assertEqual(other.post(base, data=json.dumps({**command, "request_key": "metrics-api-3"}),
            content_type="application/json").status_code, 404)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_stale_run_recovers_with_its_checkpointed_request_without_sending(self):
        job = self.queue()
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.RUNNING)
        _attempt(job.pk, 0)
        _record(job.pk, 0, values=dict(zip(HOSTS, [7, None, 3])), cost="0.02")
        _attempt(job.pk, 1)  # sent, never answered
        JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now() - timedelta(minutes=10))
        with patch("jobs.domain_metrics.collect_bulk_ranks", side_effect=AssertionError("no request")), \
                patch("jobs.domain_metrics.collect_bulk_spam_score", side_effect=AssertionError("no request")):
            self.assertEqual(recover_metrics(), 1)
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "request_outcome_unknown"))
        self.assertEqual([row["domain_rank"] for row in job.output["targets"]], [7, None, 3])
        self.assertEqual(job.steps.get(sequence=2).status, JobStep.Status.FAILED)
        self.assertFalse(SerpConfiguration.objects.get(pk=self.config.pk).domain_metrics_enabled)
