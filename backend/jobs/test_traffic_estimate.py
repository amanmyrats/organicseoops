from datetime import timedelta
from decimal import Decimal
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from cryptography.fernet import Fernet
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from providers.services import _provider_cipher
from tenancy.services import create_organization, create_project
from .models import JobRun, JobStatus, JobStep
from .serp import SerpCapacityError
from .serp_transport import SerpError
from .services import retry_job
from .traffic_estimate import HANDLER, METHOD, STAGE, execute_estimate, parse_estimate, queue_estimate, recover_estimates


def payload(target="traffic.example.com", *, cost=0.0101, metrics="default", location=2840, language="en"):
    organic = {"pos_1": 4, "pos_2_3": 7, "pos_4_10": 20, "pos_11_20": 31, "pos_21_30": 9, "pos_31_40": 1, "pos_41_50": 0,
        "pos_51_60": 0, "pos_61_70": 0, "pos_71_80": 0, "pos_81_90": 0, "pos_91_100": 0,
        "etv": 1234.5, "count": 72, "estimated_paid_traffic_cost": 987.25}
    items = [] if metrics is None else [{"se_type": "google", "target": target,
        "metrics": {"organic": organic if metrics == "default" else metrics}}]
    return {"status_code": 20000, "cost": cost, "tasks": [{"id": "10221234-1234-0001-0000-abcdef", "status_code": 20000,
        "data": {"targets": [target], "location_code": location, "language_code": language, "item_types": ["organic"], "ignore_synonyms": False},
        "result": [{"location_code": location, "language_code": language, "total_count": len(items), "items_count": len(items), "items": items}]}]}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class TrafficEstimateTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("traffic@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Traffic org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Traffic project",
            canonical_origin="https://traffic.example.com")
        self.config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:" + _provider_cipher().encrypt(json.dumps(["login", "secret"]).encode()).decode(),
            locations={"2840": "United States"}, languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.002"),
            monthly_exposure_usd=Decimal("1"), reviewed_until=timezone.now() + timedelta(days=10),
            keyword_locations={"2840": "United States"}, keyword_languages={"en": "English"},
            traffic_enabled=True, traffic_estimated_cost_usd=Decimal("0.02"),
            traffic_reviewed_until=timezone.now() + timedelta(days=10), traffic_review_reference="P3A12-traffic-review")
        self.data = {"scope": "project", "origin": "https://traffic.example.com", "location_code": 2840, "language_code": "en",
            "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}

    def queue(self, key="traffic-request-1", **changes):
        with patch("jobs.tasks.estimate_organic_traffic_task.apply_async") as dispatch:
            job = queue_estimate(**{**dict(project=self.project, actor=self.owner, data=self.data,
                revision=self.config.revision, request_key=key), **changes})
        self.dispatch = dispatch
        return job

    def execute(self, job, response=None, *, error=None):
        sent = []

        def transport(target, data, credentials, *, checkpoint, before_send):
            checkpoint(); before_send(); sent.append((target, data["location_code"], data["language_code"], tuple(credentials)))
            if error:
                raise SerpError(error)
            return response if response is not None else payload()
        with patch("jobs.traffic_estimate.collect_traffic", side_effect=transport):
            result = execute_estimate(job.pk)
        return result, sent

    def test_queue_reserves_shared_exposure_once_and_uses_traffic_meter(self):
        job = self.queue()
        self.assertEqual((job.handler, job.method_version, job.status), (HANDLER, METHOD, JobStatus.QUEUED))
        self.assertEqual(job.usage.provider, "dataforseo_traffic")
        self.assertEqual(job.config_snapshot["target_source"]["hostname"], "traffic.example.com")
        self.assertEqual(job.config_snapshot["location_label"], "United States")
        self.config.refresh_from_db()
        self.assertEqual(self.config.reserved_exposure_usd, Decimal("0.02"))
        self.assertEqual(self.queue().pk, job.pk)
        self.config.refresh_from_db()
        self.assertEqual(self.config.reserved_exposure_usd, Decimal("0.02"))
        with self.assertRaises(ValidationError):
            self.queue(data={**self.data, "language_code": "de"})

    def test_disabled_unreviewed_market_and_underfunded_selections_are_refused(self):
        with self.assertRaises(ValidationError):
            self.queue(key="traffic-market-1", data={**self.data, "location_code": 2276})
        with self.assertRaises(ValidationError):
            self.queue(key="traffic-cost-1", data={**self.data, "max_cost_usd": "0.01"})
        with self.assertRaises(ValidationError):
            self.queue(key="traffic-ack-1", data={**self.data, "acknowledge_paid_disclosure": False})
        with self.assertRaises(ValidationError):
            self.queue(key="traffic-www-1", data={**self.data, "origin": "https://www.traffic.example.com"})
        SerpConfiguration.objects.filter(pk=self.config.pk).update(traffic_enabled=False)
        with self.assertRaises(ValidationError):
            self.queue(key="traffic-off-1")
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())

    def test_shared_provider_slot_blocks_a_second_paid_request(self):
        self.queue()
        with self.assertRaises(SerpCapacityError):
            self.queue(key="traffic-request-2")

    def test_execution_sends_once_and_retains_labeled_estimate(self):
        job = self.queue()
        result, sent = self.execute(job)
        self.assertTrue(result)
        self.assertEqual(sent, [("traffic.example.com", 2840, "en", ("login", "secret"))])
        job.refresh_from_db()
        self.assertEqual(job.status, JobStatus.SUCCEEDED)
        estimate = job.output["estimate"]
        self.assertEqual(estimate["estimated_monthly_organic_traffic"], "1234.5")
        self.assertEqual(estimate["ranking_keyword_count"], 72)
        self.assertEqual(estimate["ranking_position_buckets"]["pos_4_10"], 20)
        self.assertIn("not_actual_visits", job.output["estimate_meaning"])
        self.assertFalse(job.output["raw_response_retained"])
        step = job.steps.get()
        self.assertEqual((step.name, step.status, step.output["reported_cost_usd"]), (STAGE, JobStep.Status.SUCCEEDED, "0.0101"))
        job.usage.refresh_from_db()
        self.assertEqual(job.usage.actual_units, 1)
        self.assertFalse(self.execute(job)[0])  # no second paid request

    def test_missing_metrics_never_mean_zero_traffic(self):
        output = parse_estimate(payload(metrics=None), self.data, {"scope": "project", "origin": self.data["origin"],
            "hostname": "traffic.example.com", "source_sha256": "a" * 64})
        self.assertIsNone(output["estimate"])
        self.assertEqual(output["absence_meaning"], "missing_or_null_estimate_never_means_zero_traffic")

    def test_mismatched_echo_or_target_is_malformed(self):
        proof = {"scope": "project", "origin": self.data["origin"], "hostname": "traffic.example.com", "source_sha256": "a" * 64}
        for bad in (payload(target="other.example.com"), payload(location=2276), {"status_code": 40000, "tasks": []}):
            with self.subTest(bad=str(bad)[:60]), self.assertRaises(SerpError) as raised:
                parse_estimate(bad, self.data, proof)
            self.assertEqual(raised.exception.category, "malformed_response")

    def test_reported_cost_over_reservation_disables_every_dataforseo_capability(self):
        SerpConfiguration.objects.filter(pk=self.config.pk).update(enabled=True, backlink_enabled=False)
        job = self.queue()
        result, _sent = self.execute(job, payload(cost=0.5))
        self.assertFalse(result)
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.FAILED, "reported_cost_exceeded_estimate"))
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertFalse(config.traffic_enabled or config.enabled or config.keyword_enabled or config.backlink_enabled)
        self.assertEqual(config.revision, self.config.revision + 1)

    def test_unknown_outcome_recovery_never_resends_and_retry_is_refused(self):
        job = self.queue()
        result, sent = self.execute(job, error="request_outcome_unknown")
        self.assertFalse(result)
        self.assertEqual(len(sent), 1)
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.FAILED, "request_outcome_unknown"))
        self.assertFalse(SerpConfiguration.objects.get(pk=self.config.pk).traffic_enabled)  # unknown cost stops the capability
        with self.assertRaises(ValidationError):
            retry_job(job=job, actor=self.owner, idempotency_key="traffic-retry-1")

    def test_stale_running_job_recovers_as_unknown_without_a_request(self):
        job = self.queue()
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.RUNNING, updated_at=timezone.now() - timedelta(minutes=10))
        with patch("jobs.traffic_estimate.collect_traffic", side_effect=AssertionError("no request")):
            self.assertEqual(recover_estimates(), 1)
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.FAILED, "request_outcome_unknown"))

    def test_private_api_lists_history_and_requires_manager_for_paid_command(self):
        job = self.queue()
        client = Client(); client.force_login(self.owner)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/traffic-estimates/"
        body = client.get(url).json()
        self.assertEqual((body["method"], body["actual_traffic"], body["can_manage"]), (METHOD, False, True))
        self.assertEqual(body["jobs"][0]["id"], job.pk)
        self.assertEqual(body["capabilities"]["locations"], [{"code": 2840, "label": "United States"}])
        stranger = get_user_model().objects.create_user("stranger@example.com", password="test-password")
        client.force_login(stranger)
        self.assertIn(client.get(url).status_code, {403, 404})
        response = client.post(url, data=json.dumps({"command": "estimate", "estimate": self.data, "revision": 1,
            "request_key": "traffic-stranger-1"}), content_type="application/json")
        self.assertIn(response.status_code, {403, 404})
