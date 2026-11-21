from datetime import timedelta
from decimal import Decimal
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from integrations.serp_models import SerpConfiguration
from providers.services import _provider_cipher
from tenancy.models import MembershipRole, OrganizationMembership
from tenancy.services import create_organization, create_project
from .local_grid_job import HANDLER, METHOD, _attempt, _record, execute_grid, queue_grid, recover_grids
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SerpCapacityError
from .serp_transport import SerpError
from .services import retry_job


def place(rank, place_id, domain=None, title=None):
    return {"type": "maps_search", "rank_absolute": rank, "rank_group": rank, "title": title or place_id,
        "place_id": place_id, "domain": domain, "rating": {"value": 4.5, "votes_count": 10}}


def maps_payload(task, *, items=None, cost=0.002, task_status=20000, echo=None):
    items = [place(1, "rival-1"), place(2, "target-place", "target.example"), place(3, "rival-2")] if items is None else items
    return {"status_code": 20000, "cost": cost, "tasks": [{"id": "maps-task-1", "status_code": task_status,
        "data": echo or {key: task[key] for key in ("keyword", "language_code", "location_coordinate")},
        "result": [{"items_count": len(items), "items": items}]}]}


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class LocalGridJobTests(TransactionTestCase):
    def setUp(self):
        self.owner = get_user_model().objects.create_user("grid@example.com", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.organization = create_organization(user=self.owner, name="Grid org")
        self.project = create_project(organization=self.organization, user=self.owner, name="Grid project",
            canonical_origin="https://target.example")
        self.config = SerpConfiguration.objects.create(
            encrypted_credentials="v1:" + _provider_cipher().encrypt(json.dumps(["login", "secret"]).encode()).decode(),
            enabled=True, locations={"2840": "United States"}, languages={"en": "English"}, estimated_task_cost_usd=Decimal("0.002"),
            monthly_exposure_usd=Decimal("1"), reviewed_until=timezone.now() + timedelta(days=10),
            maps_enabled=True, maps_price_per_request_usd=Decimal("0.002"),
            maps_reviewed_until=timezone.now() + timedelta(days=10), maps_review_reference="P3A12-maps-review")
        self.data = {"keyword": "emergency plumber", "language_code": "en",
            "grid": {"center_latitude": "41.0082", "center_longitude": "28.9784", "size": 3, "spacing_km": "1"},
            "target": {"place_ids": ["target-place"], "domain": "target.example"},
            "max_cost_usd": "0.02", "acknowledge_paid_disclosure": True}

    def queue(self, key="grid-request-1", **changes):
        with patch("jobs.tasks.collect_local_grid_task.apply_async"):
            return queue_grid(**{**dict(project=self.project, actor=self.owner, data=self.data,
                revision=SerpConfiguration.objects.get(pk=self.config.pk).revision, request_key=key), **changes})

    def execute(self, job, respond=None):
        sent = []

        def transport(task, credentials, *, checkpoint, before_send):
            checkpoint(); before_send(); sent.append(task)
            return respond(task, len(sent)) if respond else maps_payload(task)
        with patch("jobs.local_grid_job.collect_maps", side_effect=transport):
            result = execute_grid(job.pk)
        job.refresh_from_db()
        return result, sent

    def test_queue_reserves_the_run_exposure_and_one_unit_per_point(self):
        job = self.queue()
        self.assertEqual((job.handler, job.method_version, job.status), (HANDLER, METHOD, JobStatus.QUEUED))
        self.assertEqual((job.config_snapshot["points"], job.config_snapshot["estimated_total_usd"]), (9, "0.018000"))
        self.assertEqual((job.usage.provider, job.usage.reserved_units), ("dataforseo_maps", 9))
        self.assertEqual(SerpConfiguration.objects.get(pk=self.config.pk).reserved_exposure_usd, Decimal("0.02"))
        self.assertEqual(self.queue().pk, job.pk)  # same key, same selection: no second reservation
        self.assertEqual(SerpConfiguration.objects.get(pk=self.config.pk).reserved_exposure_usd, Decimal("0.02"))
        with self.assertRaises(SerpCapacityError):
            self.queue(key="grid-request-2")  # the shared DataForSEO slot is busy
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.CANCELLED)
        refused = {"underfunded": {"max_cost_usd": "0.017"}, "language": {"language_code": "de"},
            "operator": {"keyword": "site:plumber"}, "unacknowledged": {"acknowledge_paid_disclosure": False},
            "unnormalized": {"target": {"domain": "WWW.target.example"}}, "size": {"grid": {**self.data["grid"], "size": 4}}}
        for name, change in refused.items():
            with self.subTest(name), self.assertRaises(ValidationError):
                self.queue(key=f"grid-refused-{name}", data={**self.data, **change})
        SerpConfiguration.objects.filter(pk=self.config.pk).update(maps_enabled=False)
        with self.assertRaises(ValidationError):
            self.queue(key="grid-disabled-1")
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_full_run_sends_each_point_once_and_scores_it(self):
        job = self.queue()
        result, sent = self.execute(job)
        self.assertTrue(result)
        self.assertEqual(len(sent), 9)
        self.assertEqual(len({task["location_coordinate"] for task in sent}), 9)
        self.assertEqual({(task["device"], task["os"], task["depth"], task["max_crawl_pages"]) for task in sent},
            {("desktop", "windows", 20, 1)})
        self.assertEqual(job.status, JobStatus.SUCCEEDED)
        scoring = job.output["scoring"]
        self.assertEqual((scoring["average_rank"], scoring["points_scored"], scoring["buckets"]["good"]), ("2.00", 9, 9))
        self.assertEqual(scoring["competitors"][0]["place_id"], "rival-1")
        self.assertEqual((job.output["reported_cost_usd"], job.output["points_not_attempted"]), ("0.018", 0))
        self.assertFalse(job.output["raw_response_retained"])
        self.assertEqual(job.steps.filter(status=JobStep.Status.SUCCEEDED).count(), 9)
        job.usage.refresh_from_db()
        self.assertEqual(job.usage.actual_units, 9)
        self.assertFalse(self.execute(job)[0])  # never a second run of the same job

    def test_reported_cost_over_the_price_stops_the_run_and_every_capability(self):
        job = self.queue()
        result, sent = self.execute(job, lambda task, count: maps_payload(task, cost=0.0025))
        self.assertFalse(result)
        self.assertEqual(len(sent), 1)
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "reported_cost_exceeded_estimate"))
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertFalse(config.maps_enabled or config.enabled or config.keyword_enabled or config.traffic_enabled)
        self.assertEqual(config.revision, self.config.revision + 1)

    def test_unknown_outcome_keeps_checkpointed_points_and_never_resends(self):
        job = self.queue()

        def respond(task, count):
            if count == 3:
                raise SerpError("request_outcome_unknown")
            return maps_payload(task)
        result, sent = self.execute(job, respond)
        self.assertFalse(result)
        self.assertEqual(len(sent), 3)
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "request_outcome_unknown"))
        self.assertEqual((job.output["scoring"]["points_scored"], job.output["points_not_attempted"]), (2, 6))
        self.assertIsNone(job.output["reported_cost_usd"])
        self.assertEqual(job.steps.get(sequence=3).output["state"], "outcome_unknown")
        config = SerpConfiguration.objects.get(pk=self.config.pk)
        self.assertEqual((config.maps_enabled, config.enabled), (False, True))  # only Maps stops on an unknown charge
        job.usage.refresh_from_db()
        self.assertEqual(job.usage.actual_units, 3)
        with self.assertRaises(ValidationError):
            retry_job(job=job, actor=self.owner, idempotency_key="grid-retry-1")

    def test_cancel_during_a_request_records_its_cost_and_stops_before_the_next_point(self):
        job, sent = self.queue(), []

        def transport(task, credentials, *, checkpoint, before_send):
            checkpoint(); before_send(); sent.append(task)
            if len(sent) == 1:
                JobCancellation.objects.create(job=job, requested_by=self.owner)
            checkpoint()  # the real transport checks again after reading the body
            return maps_payload(task)
        with patch("jobs.local_grid_job.collect_maps", side_effect=transport):
            self.assertFalse(execute_grid(job.pk))
        job.refresh_from_db()
        self.assertEqual(len(sent), 1)
        self.assertEqual((job.status, job.output), (JobStatus.CANCELLED, {}))
        step = job.steps.get()
        self.assertEqual((step.status, step.output["reported_cost_usd"]), (JobStep.Status.SUCCEEDED, "0.002"))
        self.assertTrue(SerpConfiguration.objects.get(pk=self.config.pk).maps_enabled)

    def test_failed_task_continues_but_a_malformed_response_stops_the_run(self):
        job = self.queue()

        def respond(task, count):
            if count == 2:
                return maps_payload(task, task_status=40501)
            if count == 4:
                return maps_payload(task, echo={**{key: task[key] for key in ("keyword", "language_code")},
                    "location_coordinate": "0.0000000,0.0000000,15z"})
            return maps_payload(task)
        result, sent = self.execute(job, respond)
        self.assertFalse(result)
        self.assertEqual(len(sent), 4)
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "malformed_response"))
        self.assertEqual((job.output["scoring"]["points_scored"], job.output["scoring"]["points_failed"]), (2, 2))
        self.assertEqual(job.steps.get(sequence=2).error_category, "provider_task_unavailable")
        self.assertEqual(job.output["reported_cost_usd"], "0.008")
        self.assertTrue(SerpConfiguration.objects.get(pk=self.config.pk).maps_enabled)  # every charge is known

    def test_private_api_viewer_reads_manager_runs_and_other_tenants_get_404(self):
        base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/local-grid/"
        owner = Client(); owner.force_login(self.owner)
        command = {"command": "run", "run": self.data, "revision": self.config.revision, "request_key": "grid-api-1"}
        with patch("jobs.tasks.collect_local_grid_task.apply_async"):
            response = owner.post(base, data=json.dumps(command), content_type="application/json")
        self.assertEqual(response.status_code, 202)
        job_id = response.json()["job"]["id"]
        viewer_user = get_user_model().objects.create_user("grid-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user, role=MembershipRole.VIEWER)
        viewer = Client(); viewer.force_login(viewer_user)
        listing = viewer.get(base).json()
        self.assertEqual((listing["method"], listing["can_manage"], listing["jobs"][0]["id"]), (METHOD, False, job_id))
        self.assertEqual(listing["capabilities"]["price_status"], "pending_confirmation")
        self.assertEqual(viewer.get(f"{base}jobs/{job_id}/").status_code, 200)
        self.assertEqual(viewer.post(base, data=json.dumps({**command, "request_key": "grid-api-2"}),
            content_type="application/json").status_code, 403)
        self.assertEqual(viewer.post(f"{base}jobs/{job_id}/", data=json.dumps({"command": "cancel"}),
            content_type="application/json").status_code, 403)
        # Another organization: its owner cannot see this project or reach this run through their own project.
        other_user = get_user_model().objects.create_user("grid-other@example.com", password="test-password")
        EmailAddress.objects.create(user=other_user, email=other_user.email, verified=True, primary=True)
        other_org = create_organization(user=other_user, name="Other grid org")
        other_project = create_project(organization=other_org, user=other_user, name="Other", canonical_origin="https://other.example")
        other = Client(); other.force_login(other_user)
        self.assertEqual(other.get(base).status_code, 404)
        self.assertEqual(other.get(f"{base}jobs/{job_id}/").status_code, 404)
        self.assertEqual(other.get(f"/api/organizations/{other_org.pk}/projects/{other_project.pk}/local-grid/jobs/{job_id}/").status_code, 404)
        self.assertEqual(other.post(base, data=json.dumps({**command, "request_key": "grid-api-3"}),
            content_type="application/json").status_code, 404)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_stale_run_recovers_with_its_checkpointed_points_without_a_request(self):
        job = self.queue()
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.RUNNING)
        _attempt(job.pk, 0)
        _record(job.pk, 0, places=[{"rank": 4, "title": "Target", "place_id": "target-place", "domain": None,
            "rating": None, "votes": None}], cost="0.002")
        _attempt(job.pk, 1)  # sent, never answered
        JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now() - timedelta(minutes=10))
        with patch("jobs.local_grid_job.collect_maps", side_effect=AssertionError("no request")):
            self.assertEqual(recover_grids(), 1)
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), (JobStatus.PARTIALLY_SUCCEEDED, "request_outcome_unknown"))
        self.assertEqual((job.output["scoring"]["average_rank"], job.output["points_attempted"]), ("4.00", 2))
        self.assertEqual(job.steps.get(sequence=2).status, JobStep.Status.FAILED)
        self.assertFalse(SerpConfiguration.objects.get(pk=self.config.pk).maps_enabled)
