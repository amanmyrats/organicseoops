from datetime import timedelta
from decimal import Decimal
import json
import os
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import Client, override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from kombu.exceptions import OperationalError

from config.test_foundations import TEST_STORAGES
from tenancy.artifacts import read_project_artifact
from tenancy.models import OrganizationMembership, OrganizationTrial, Project
from tenancy.services import update_project_configuration
from . import test_authority_link_sources as source_fixtures
from . import test_crawling as transport_fixtures
from .authority_link_collection import (
    COLLECTION_METHOD, HANDLER, execute_static_link_collection, compare_static_link_observations,
    queue_static_link_collection, read_static_destination_candidate, read_static_link_observation,
    read_static_mention_candidate, selection_snapshot, REFERENCE_COLLECTION_METHOD, REFERENCE_METHOD,
)
from .crawling import CrawlScope, SafeFetcher
from .models import Artifact, JobRun, JobStatus, UsageReservation
from .services import cancel_job, create_job, dispatch_pending, queue_job


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}), DEBUG=True)
class StaticLinkCollectionTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    def source_job(self, key="static-source-request", **changes):
        with patch("jobs.tasks.execute_static_link_collection_task.apply_async") as dispatch:
            job = queue_static_link_collection(**{**dict(project=self.project, actor=self.owner,
                data={"link_review_id": self.approved.pk, "source_collection_permission": True}, idempotency_key=key), **changes})
        self.dispatch = dispatch
        return job

    def transport(self, *, denied=False, on_request=None, html_body=None):
        self.requests = []
        responses = [transport_fixtures.FakeResponse(200, b"User-agent: *\nDisallow: /" if denied else b"User-agent: *\nDisallow:\n",
            {"Content-Type": "text/plain"}), transport_fixtures.FakeResponse(200,
            html_body if html_body is not None else (f'<p>Private unrelated fixture-contact@example.invalid</p><a href="{self.data["target_url"]}" rel="nofollow">Target only</a>').encode(),
            {"Content-Type": "text/html"})]

        def factory(*_args):
            self.requests.append(len(self.requests) + 1)
            if on_request:
                on_request(len(self.requests))
            return transport_fixtures.FakeConnection(responses.pop(0))

        return SafeFetcher(CrawlScope(frozenset({"publisher.example.invalid"})), timeout=8, max_redirects=2,
            max_bytes=128 * 1024, resolver=lambda *_args: ["93.184.216.34"], connection_factory=factory)

    def read(self, job, **changes):
        return read_static_link_observation(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_actual_foreign_scope_separate_permission_direct_queue_and_model_snapshot_retry_schedule_denials(self):
        data = {"link_review_id": self.approved.pk, "source_collection_permission": True}
        config = selection_snapshot(self.project, self.owner, data)
        for changes in ({"source_collection_permission": False}, {"link_review_id": True}, {"url": self.data["source_url"]}):
            with self.assertRaises(ValidationError): self.source_job(data={**data, **changes})
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign collection", canonical_origin="https://foreign.example.invalid")
        with self.assertRaises(PermissionDenied): self.source_job(project=foreign)
        for altered in ({}, {**config, "binding": {**config["binding"], "target_url": "https://own.example.invalid/other"}}):
            with self.assertRaises((ValidationError, PermissionDenied)):
                queue_job(project=self.project, actor=self.owner, handler=HANDLER, input_snapshot=data,
                    config_snapshot=altered, idempotency_key="generic-current-selection")
        first = self.source_job()
        with self.assertRaises(ValidationError):
            create_job(project=self.project, actor=self.owner, handler=HANDLER, input_snapshot=data,
                config_snapshot=config, idempotency_key="direct-retry", retry_of=first)
        with self.assertRaises(ValidationError):
            JobRun.objects.create(project=self.project, organization=self.organization, actor=self.owner, handler=HANDLER,
                method_version=COLLECTION_METHOD, input_snapshot=data, config_snapshot=config, scheduled_for=timezone.now())
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_dispatch_broker_recovery_current_source_loss_and_prestart_cancel_release_without_network(self):
        job = self.source_job()
        JobRun.objects.filter(pk=job.pk).update(dispatched_at=None)
        with patch("jobs.tasks.execute_static_link_collection_task.apply_async", side_effect=OperationalError("Fixture no broker")):
            self.assertFalse(dispatch_pending(job.pk))
        job.refresh_from_db(); self.assertEqual(job.dispatch_error, "broker_unavailable")
        with patch("jobs.tasks.execute_static_link_collection_task.apply_async") as task:
            self.assertTrue(dispatch_pending(job.pk))
            self.assertFalse(dispatch_pending(job.pk))
            task.assert_called_once()
        cancelled = self.source_job("static-source-cancel")
        cancel_job(job=cancelled, actor=self.owner)
        transport = self.transport()
        self.assertFalse(execute_static_link_collection(cancelled.pk, fetcher=transport))
        self.assertEqual(self.requests, [])
        cancelled.refresh_from_db(); self.assertEqual(cancelled.usage.state, UsageReservation.State.RELEASED)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        JobRun.objects.filter(pk=job.pk).update(dispatched_at=None)
        with patch("jobs.tasks.execute_static_link_collection_task.apply_async") as task:
            self.assertFalse(dispatch_pending(job.pk)); task.assert_not_called()
        job.refresh_from_db()
        self.assertEqual(job.status, JobStatus.CANCELLED)
        self.assertEqual(job.usage.actual_units, 0)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticLinkComparisonTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport

    def collected(self, key, body=None):
        job = self.source_job(key)
        self.assertTrue(execute_static_link_collection(job.pk, fetcher=self.transport(html_body=body)))
        job.refresh_from_db()
        self.assertEqual(job.status, JobStatus.SUCCEEDED)
        # Keep the following no-write capture complete despite this fixture's
        # repeated full current-source readbacks under DEBUG query logging.
        connection.queries_log.clear()
        return job

    def compare(self, previous, current, **changes):
        return compare_static_link_observations(**{**dict(project=self.project, actor=self.owner,
            previous_job_id=previous.pk, current_job_id=current.pk), **changes})

    def test_actual_dated_same_source_not_observed_again_is_only_a_candidate_with_no_write_or_network(self):
        previous = self.collected("dated-static-before")
        current = self.collected("dated-static-after", b"<p>Bounded static document with no selected absolute target markup</p>")
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("Comparison cannot fetch")), CaptureQueriesContext(connection) as queries:
            result = self.compare(previous, current)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", row["sql"], source_fixtures.re.I) for row in queries))
        self.assertTrue(result["comparable"])
        self.assertEqual(result["state"], "target_markup_not_observed_again_candidate_not_verified_link_loss")
        self.assertEqual(result["previous"]["observed_at"], previous.output["observed_at"])
        self.assertEqual(result["current"]["observed_at"], current.output["observed_at"])
        self.assertEqual(result["unlinked_or_lost_link"], "not_established")
        self.assertTrue(result["body_changed"])
        self.assertNotIn("fixture-contact", json.dumps(result))
        self.assertEqual(result["previous"]["matching_target_count"], 1)
        self.assertEqual(result["current"]["matching_target_count"], 0)
        for first, second in ((previous, previous), (current, previous)):
            with self.assertRaises(ValidationError): self.compare(first, second)
        with self.assertRaises(ValidationError): self.compare(previous, current, previous_job_id=True)
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign comparison", canonical_origin="https://foreign.example.invalid")
        with self.assertRaises(PermissionDenied): self.compare(previous, current, project=foreign)
        original = current.artifacts.get()
        Artifact.objects.filter(pk=original.pk).update(project=foreign)
        with self.assertRaises(ValidationError): self.compare(previous, current)
        Artifact.objects.filter(pk=original.pk).update(project=self.project)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        with self.assertRaises(PermissionDenied): self.compare(previous, current)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticMentionCandidateTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport

    def setUp(self):
        source_fixtures.StaticSourceFixture.setUp(self)
        from providers.models import AIModelCapability, AIProvider
        from providers.services import configure_model, create_provider, create_provider_account
        config = update_project_configuration(project=self.project, user=self.owner, expected_revision=2,
            changes={"target_country": "Türkiye", "target_languages": ["en"]})
        self.data["configuration_revision"] = config.revision
        draft = self.record(request_key="body-match-current-link")
        self.approved = self.transition(self.transition(draft, "review"), "approved")
        operator = get_user_model().objects.create_superuser("body-match-staff@example.invalid", "fixture-password")
        provider = create_provider(actor=operator, key="mention-fixture", name="Mention fixture", kind=AIProvider.Kind.OPENAI, enabled=True)
        account = create_provider_account(actor=operator, provider=provider, label="Fixture only", secret_reference="env:OPENAI_API_KEY")
        model = configure_model(actor=operator, provider=provider, identifier="mention-fixture", name="Mention fixture",
            capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT], max_output_tokens=2048,
            capability_source="https://provider.example.invalid/models", capabilities_verified_at=timezone.now(),
            input_price_usd_per_million=Decimal("0.1"), output_price_usd_per_million=Decimal("1"),
            pricing_source="https://provider.example.invalid/prices", pricing_verified_at=timezone.now(), access_tier="standard", enabled=True)
        self.research_data = {"topic": "Human mention candidate review", "mapping_id": None, "language": "en",
            "source_urls": [self.data["source_url"]], "model_id": model.pk, "account_id": account.pk,
            "max_output_tokens": 512, "max_cost_usd": "0.1", "allow_free": False}

    def sources(self, key, body=b"<p>Evidence useful.</p><p>Unrelated private fixture-contact@example.invalid</p>"):
        from .authority import POLICY, record_authority_prospect
        from .crawling import FetchResponse
        from .research import execute_research, queue_research
        with patch("jobs.tasks.execute_research_task.apply_async"):
            research = queue_research(project=self.project, actor=self.owner, data=self.research_data, idempotency_key=key + "-research")
        class Fetcher:
            def fetch(inner, url, *, before_request):
                before_request(url)
                return FetchResponse(url=url, status=200, headers={"content-type": "text/html"}, body=body)
        def no_synthesis(**_kwargs):
            raise ValidationError("Fixture source stays actual partial; no AI output required.")
        with patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-not-real"}):
            self.assertTrue(execute_research(research.pk, fetcher=Fetcher(), request=no_synthesis))
        research.refresh_from_db(); self.assertEqual(research.status, JobStatus.PARTIALLY_SUCCEEDED)
        intake = {"policy": POLICY, "research_job_id": research.pk, "source_index": 0, "quote": "Evidence useful.",
            "relevance": "Human selected mention candidate; not automatic brand classification.", "proposed_action": "mention",
            "target_url": self.data["source_url"], "draft_text": "Human reviewed mention discussion, not a site change.",
            "use_permission": True, "storage_permission": True, "outreach_permission": True}
        row = record_authority_prospect(project=self.project, actor=self.owner, request_key=key + "-draft", intake=intake,
            assignee_id=self.owner.pk, state="draft", reason="Human-selected quote.")
        draft = row
        for state in ("review", "approved"):
            row = record_authority_prospect(project=self.project, actor=self.owner, request_key=key + "-" + state,
                intake=intake, assignee_id=self.owner.pk, state=state, reason="Exact human judgment.",
                prospect_id=row.prospect_id, expected_revision=row.revision)
        static = self.source_job(key + "-static")
        self.assertTrue(execute_static_link_collection(static.pk, fetcher=self.transport(html_body=body)))
        static.refresh_from_db(); self.assertEqual(static.status, JobStatus.SUCCEEDED)
        connection.queries_log.clear()
        return row, static, draft

    def candidate(self, row, static, **changes):
        return read_static_mention_candidate(**{**dict(project=self.project, actor=self.owner,
            prospect_review_id=row.pk, static_job_id=static.pk), **changes})

    def test_actual_human_approved_quote_same_body_static_candidate_without_sql_write_network_or_unlinked_proof(self):
        row, static, draft = self.sources("mention-actual")
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No network")), patch(
            "jobs.research.create_response", side_effect=AssertionError("No AI")), CaptureQueriesContext(connection) as queries:
            result = self.candidate(row, static)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", item["sql"], source_fixtures.re.I) for item in queries))
        self.assertEqual(result["state"], "human_mention_target_not_observed_candidate_not_verified_unlinked")
        self.assertEqual(result["prospect"]["quote"], "Evidence useful.")
        self.assertEqual(result["research"]["retrieved_at"], row.source_evidence["retrieved_at"])
        self.assertEqual(result["static"]["observed_at"], static.output["observed_at"])
        self.assertEqual(result["research"]["original_response_sha256"], result["static"]["body_sha256"])
        self.assertEqual(result["unlinked_or_lost_link"], "not_established")
        self.assertNotIn("fixture-contact", json.dumps(result))
        for changes in ({"prospect_review_id": True}, {"static_job_id": 0}, {"static_job_id": 2**53}):
            with self.assertRaises(ValidationError): self.candidate(row, static, **changes)
        with self.assertRaises(ValidationError): self.candidate(draft, static)
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign mention", canonical_origin="https://foreign.example.invalid")
        with self.assertRaises(PermissionDenied): self.candidate(row, static, project=foreign)
        artifact = static.artifacts.get()
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes + 1)
        with self.assertRaises(ValidationError): self.candidate(row, static)
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        with self.assertRaises(PermissionDenied): self.candidate(row, static)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="owner")
        from .authority import record_authority_prospect
        record_authority_prospect(project=self.project, actor=self.owner, request_key="mention-reopened", intake=row.intake,
            assignee_id=self.owner.pk, state="draft", reason="Fresh human correction.", prospect_id=row.prospect_id, expected_revision=row.revision)
        with self.assertRaises(ValidationError): self.candidate(row, static)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticDestinationCandidateTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport

    def collected(self, key, body=None):
        job = self.source_job(key)
        self.assertTrue(execute_static_link_collection(job.pk, fetcher=self.transport(html_body=body)))
        job.refresh_from_db(); self.assertEqual(job.status, JobStatus.SUCCEEDED)
        connection.queries_log.clear()
        return job

    def candidate(self, job, **changes):
        return read_static_destination_candidate(**{**dict(project=self.project, actor=self.owner, static_job_id=job.pk), **changes})

    def test_actual_static_positive_and_separate_404_private_target_without_write_network_or_site_approval(self):
        job = self.collected("static-destination-positive")
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            result = self.candidate(job)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", item["sql"], source_fixtures.re.I) for item in queries))
        self.assertTrue(result["destination_recovery_candidate"])
        self.assertEqual(result["state"], "dated_static_target_and_http_missing_destination_candidate")
        self.assertEqual(result["target"], self.approved.target_evidence)
        self.assertEqual(result["target"]["status_code"], 404)
        self.assertEqual(result["static"]["observed_at"], job.output["observed_at"])
        self.assertEqual(result["static"]["matching_target_count"], 1)
        self.assertEqual(result["site_or_outreach_approval"], "separate_human_workflows")
        self.assertNotIn("fixture-contact", json.dumps(result))
        self.assertNotIn("matching_links", result["static"])
        self.assertLess(len(json.dumps(result).encode()), 32768)
        for value in (True, 0, 2**53):
            with self.assertRaises(ValidationError): self.candidate(job, static_job_id=value)
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign destination", canonical_origin="https://foreign.example.invalid")
        with self.assertRaises(PermissionDenied): self.candidate(job, project=foreign)
        artifact = self.page.raw_artifact
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes + 1)
        with self.assertRaises(ValidationError): self.candidate(job)
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes)
        original = read_project_artifact
        def revoke_after_static_read(**kwargs):
            body = original(**kwargs)
            OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
            return body
        with patch("jobs.authority_link_collection.read_project_artifact", side_effect=revoke_after_static_read), self.assertRaises(PermissionDenied):
            self.candidate(job)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticDestinationCandidateAPITests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport
    collected = StaticDestinationCandidateTests.collected

    @property
    def url(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/authority-link-sources/destination-candidate/"

    def test_actual_private_read_no_write_network_strict_scalar_foreign_tamper_and_role_loss(self):
        job = self.collected("static-destination-api")
        self.assertEqual(self.client.get(self.url, {"static_job_id": job.pk}).status_code, 401)
        self.client.force_login(self.owner)
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            response = self.client.get(self.url, {"static_job_id": job.pk})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(response.json()["candidate"]["destination_recovery_candidate"])
        self.assertEqual(response.json()["candidate"]["selection"], job.config_snapshot)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", item["sql"], source_fixtures.re.I) for item in queries))
        self.assertNotIn(b"fixture-contact", response.content)
        for query in ("", "?extra=1", "?static_job_id=01", "?static_job_id=true", f"?static_job_id={2**53}",
            f"?static_job_id={job.pk}&static_job_id={job.pk}", f"?static_job_id={job.pk}&other=1"):
            self.assertEqual(self.client.get(self.url + query).status_code, 400)
        self.assertEqual(self.client.post(self.url, "{}", content_type="application/json").status_code, 405)
        self.assertEqual(self.client.get(self.url, {"static_job_id": 99999999}).status_code, 403)
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign destination API", canonical_origin="https://foreign.example.invalid")
        foreign_url = f"/api/organizations/{self.organization.pk}/projects/{foreign.pk}/authority-link-sources/destination-candidate/"
        self.assertEqual(self.client.get(foreign_url, {"static_job_id": job.pk}).status_code, 403)
        artifact = self.page.raw_artifact
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes + 1)
        self.assertEqual(self.client.get(self.url, {"static_job_id": job.pk}).status_code, 409)
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes)
        original = read_project_artifact
        static_read_complete = False
        def read_static_then_target(**kwargs):
            nonlocal static_read_complete
            result = read_static_link_observation(**kwargs)
            static_read_complete = True
            return result
        def revoke_during_target_read(**kwargs):
            content = original(**kwargs)
            if static_read_complete:
                OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
            return content
        with patch("jobs.authority_links.read_project_artifact", side_effect=revoke_during_target_read), patch(
            "jobs.authority_link_collection.read_static_link_observation", side_effect=read_static_then_target):
            denied = self.client.get(self.url, {"static_job_id": job.pk})
        self.assertEqual(denied.status_code, 403)
        self.assertNotIn("candidate", denied.json())


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticMentionCandidateAPITests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport
    sources = StaticMentionCandidateTests.sources

    def setUp(self):
        # Reuse the actual combined-source fixture without inheriting its test methods.
        StaticMentionCandidateTests.setUp(self)

    @property
    def url(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/authority-link-sources/mention-candidates/"

    def test_actual_private_current_selection_exact_candidate_read_only_strict_scope_and_source_loss(self):
        row, static, _ = self.sources("mention-api-real")
        pair = {"prospect_review_id": row.pk, "static_job_id": static.pk}
        self.assertEqual(self.client.get(self.url).status_code, 401)
        self.client.force_login(self.owner)
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            listed = self.client.get(self.url)
            result = self.client.get(self.url, pair)
        self.assertEqual(listed.status_code, 200, listed.content)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(listed.json()["candidates"][0], result.json()["candidate"]["selection"])
        self.assertEqual(result.json()["candidate"]["prospect"]["quote"], row.intake["quote"])
        self.assertNotIn(b"fixture-contact", listed.content + result.content)
        self.assertLess(len(result.content), 32768)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", item["sql"], source_fixtures.re.I) for item in queries))
        self.assertEqual(result["Cache-Control"], "private, no-store")
        for query in ("?extra=1", f"?prospect_review_id={row.pk}",
            f"?prospect_review_id={row.pk}&static_job_id={static.pk}&prospect_review_id={row.pk}",
            f"?prospect_review_id=true&static_job_id={static.pk}", f"?prospect_review_id={row.pk}&static_job_id=01",
            f"?prospect_review_id={2**53}&static_job_id={static.pk}"):
            self.assertEqual(self.client.get(self.url + query).status_code, 400)
        self.assertEqual(self.client.post(self.url, "{}", content_type="application/json").status_code, 405)
        self.assertEqual(self.client.get(self.url, {**pair, "prospect_review_id": 99999999}).status_code, 403)
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign mention API", canonical_origin="https://foreign.example.invalid")
        url = f"/api/organizations/{self.organization.pk}/projects/{foreign.pk}/authority-link-sources/mention-candidates/"
        self.assertEqual(self.client.get(url, pair).status_code, 403)
        # Current-source loss during a D129 private read cannot leak the selected quote.
        original = read_project_artifact
        def revoke_after_read(**kwargs):
            content = original(**kwargs)
            OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="member")
            return content
        with patch("jobs.authority.read_project_artifact", side_effect=revoke_after_read):
            response = self.client.get(self.url, pair)
        self.assertEqual(response.status_code, 403)
        self.assertNotIn("candidate", response.json())
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="owner")
        artifact = static.artifacts.get()
        Artifact.objects.filter(pk=artifact.pk).update(size_bytes=artifact.size_bytes + 1)
        self.assertEqual(self.client.get(self.url, pair).status_code, 409)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        self.assertEqual(self.client.get(self.url).status_code, 403)


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticLinkComparisonAPITests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport
    collected = StaticLinkComparisonTests.collected

    @property
    def url(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/authority-link-sources/comparison/"

    def get(self, previous, current, **changes):
        return self.client.get(self.url, {**dict(previous_job_id=previous.pk, current_job_id=current.pk), **changes})

    def test_actual_incomparable_delivery_and_mid_read_source_revocation_or_commercial_expiry_withhold_pair(self):
        previous = self.collected("static-pair-api-positive")
        current = self.collected("static-pair-api-ambiguous", b"<template>Unclosed")
        self.client.force_login(self.owner)
        response = self.get(previous, current)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(response.json()["comparison"]["comparable"])
        self.assertEqual(response.json()["comparison"]["state"], "incomparable_ambiguous_or_truncated_coverage")
        original_read = read_project_artifact
        calls = 0
        def read_then_revoke(**kwargs):
            nonlocal calls
            result = original_read(**kwargs)
            calls += 1
            if calls == 2:
                OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
            return result
        with patch("jobs.authority_link_collection.read_project_artifact", side_effect=read_then_revoke):
            response = self.get(previous, current)
        self.assertEqual(calls, 2)
        self.assertEqual(response.status_code, 403)
        self.assertNotIn("comparison", response.json())
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="owner")
        start = timezone.now() - timedelta(days=31)
        OrganizationTrial.objects.filter(organization=self.organization).update(started_at=start, ends_at=start + timedelta(days=30))
        response = self.get(previous, current)
        self.assertEqual(response.status_code, 403)
        self.assertNotIn("comparison", response.json())
        self.assertEqual(response["Cache-Control"], "private, no-store")


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}), DEBUG=True)
class StaticURICollectionTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    transport = StaticLinkCollectionTests.transport
    read = StaticLinkCollectionTests.read

    def source_job(self, key="uri-source-request", **changes):
        return StaticLinkCollectionTests.source_job(self, key, **{**{"data": {
            "link_review_id": self.approved.pk, "source_collection_permission": True,
            "collection_method": REFERENCE_COLLECTION_METHOD}}, **changes})

    def collected(self, key, body):
        job = self.source_job(key)
        self.assertTrue(execute_static_link_collection(job.pk, fetcher=self.transport(html_body=body)))
        job.refresh_from_db()
        self.assertEqual(job.status, JobStatus.SUCCEEDED, job.error_category)
        return job

    test_current_source_loss_cancel_and_dispatch_recovery = StaticLinkCollectionTests.test_dispatch_broker_recovery_current_source_loss_and_prestart_cancel_release_without_network


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticLinkCollectionAPITests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticLinkCollectionTests.source_job
    transport = StaticLinkCollectionTests.transport

    @property
    def url(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/authority-link-sources/"

    def payload(self, **changes):
        return {**dict(link_review_id=self.approved.pk, source_collection_permission=True,
                       idempotency_key="static-api-collect"), **changes}

    def test_real_get_has_no_write_or_fetch_or_consent_and_csrf_post_exact_lookup_current_evidence_cancel(self):
        client = Client(enforce_csrf_checks=True)
        self.assertEqual(client.get(self.url).status_code, 401)
        client.force_login(self.owner)
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("GET cannot fetch")), CaptureQueriesContext(connection) as queries:
            result = client.get(self.url)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", row["sql"], source_fixtures.re.I) for row in queries))
        info = result.json()
        self.assertTrue(info["can_collect"])
        self.assertEqual(info["candidates"][0]["link_review_id"], self.approved.pk)
        self.assertTrue(info["candidates"][0]["requires_separate_collection_permission"])
        self.assertNotIn("source_collection_permission", info["candidates"][0]["binding"])
        self.assertEqual(result["Cache-Control"], "private, no-store")
        self.assertEqual(client.post(self.url, json.dumps(self.payload()), content_type="application/json").status_code, 403)
        client.get("/_allauth/browser/v1/auth/session")
        headers = {"HTTP_X_CSRFTOKEN": client.cookies["csrftoken"].value}
        def post(path, data):
            with patch("jobs.tasks.execute_static_link_collection_task.apply_async"):
                return client.post(path, json.dumps(data), content_type="application/json", **headers)
        result = post(self.url, self.payload())
        self.assertEqual(result.status_code, 202, result.content)
        job_id = result.json()["job"]["id"]
        self.assertEqual(post(self.url, self.payload()).json()["job"]["id"], job_id)
        self.assertEqual(client.get(self.url + "?idempotency_key=static-api-collect").json()["lookup"], "found")
        self.assertEqual(client.get(self.url + "?idempotency_key=static-api-missing").json()["lookup"], "not_found")
        self.assertEqual(client.get(self.url + str(job_id) + "/").json()["job"]["evidence_state"], "not_collected")
        self.assertTrue(execute_static_link_collection(job_id, fetcher=self.transport()))
        result = client.get(self.url + str(job_id) + "/")
        self.assertEqual(result.json()["job"]["evidence_state"], "current_private_readback_checked")
        self.assertNotIn(b"fixture-contact", result.content)
        second = post(self.url, self.payload(idempotency_key="static-api-cancel")).json()["job"]
        result = post(self.url + str(second["id"]) + "/", {})
        self.assertEqual(result.status_code, 202)
        self.assertEqual(result.json()["job"]["status"], "cancelled")
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        self.assertFalse(client.get(self.url).json()["can_collect"])
        result = client.get(self.url + str(job_id) + "/").json()["job"]
        self.assertIsNone(result["evidence"])
        self.assertEqual(result["evidence_state"], "retained_current_use_unavailable")

    def test_foreign_draft_permission_strict_json_queries_own_launch_cancel_rate_and_retained_loss(self):
        self.client.force_login(self.owner)
        # Malformed-input checks must reach validation; separate nested denials
        # below exercise the launch/cancel limiter without exhausting this fixture.
        allowed = patch("jobs.authority_link_collection_api.ratelimit.consume", return_value=True)
        allowed.start(); self.addCleanup(allowed.stop)
        for body, kind in (("{}", "text/plain"), ('{"link_review_id":1,"link_review_id":2}', "application/json"),
            ('{"value":NaN}', "application/json"), ('{"value":Infinity}', "application/json"), ("[]", "application/json"),
            ("{}", "application/json"), ("x" * 2049, "application/json"), ('{"x":' + "[" * 1500, "application/json")):
            self.assertEqual(self.client.post(self.url, body, content_type=kind).status_code, 409)
        for query in ("?foreign=1", "?idempotency_key=bad", "?idempotency_key=static-api-one&idempotency_key=static-api-two"):
            self.assertEqual(self.client.get(self.url + query).status_code, 400)
        with patch("jobs.authority_link_collection_api.ratelimit.consume", return_value=False) as limiter:
            self.assertEqual(self.client.post(self.url, json.dumps(self.payload()), content_type="application/json").status_code, 429)
            self.assertEqual(limiter.call_args.kwargs["action"], "authority_source_request")
        for changes in ({"source_collection_permission": False}, {"link_review_id": self.draft.pk}):
            self.assertIn(self.client.post(self.url, json.dumps(self.payload(**changes)), content_type="application/json").status_code, {403, 409})
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        job = self.source_job()
        with patch("jobs.authority_link_collection_api.ratelimit.consume", return_value=False) as limiter:
            self.assertEqual(self.client.post(self.url + str(job.pk) + "/", "{}", content_type="application/json").status_code, 429)
            self.assertEqual(limiter.call_args.kwargs["action"], "authority_source_cancel")
        foreign = Project.objects.create(organization=self.organization, name="Synthetic foreign API static source", canonical_origin="https://foreign.example.invalid")
        foreign_url = f"/api/organizations/{self.organization.pk}/projects/{foreign.pk}/authority-link-sources/"
        self.assertEqual(self.client.get(foreign_url + str(job.pk) + "/").status_code, 404)
        self.assertEqual(self.client.post(foreign_url, json.dumps(self.payload()), content_type="application/json").status_code, 403)
        self.assertEqual(self.client.get(self.url + "99999999/").status_code, 404)
        self.transition(self.approved, "draft")
        self.assertEqual(self.client.get(self.url).json()["candidates"], [])
        self.assertFalse(self.client.get(self.url + str(job.pk) + "/").json()["job"]["source_current"])


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticURICollectionAPITests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticURICollectionTests.source_job
    transport = StaticLinkCollectionTests.transport
    url = StaticLinkCollectionAPITests.url

    def payload(self, **changes):
        return StaticLinkCollectionAPITests.payload(self, **{**{"collection_method": REFERENCE_COLLECTION_METHOD}, **changes})

    test_actual_csrf_queue_lookup_current_private_and_cancellation = StaticLinkCollectionAPITests.test_real_get_has_no_write_or_fetch_or_consent_and_csrf_post_exact_lookup_current_evidence_cancel


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json"}), DEBUG=True)
class StaticURIMentionTests(source_fixtures.StaticSourceFixture, TransactionTestCase):
    source_job = StaticURICollectionTests.source_job
    transport = StaticLinkCollectionTests.transport
    setUp = StaticMentionCandidateTests.setUp
    sources = StaticMentionCandidateTests.sources
    candidate = StaticMentionCandidateTests.candidate

    def test_actual_current_approved_mention_and_uri_body_match_keep_unsupported_coverage_incomparable(self):
        body = (f'<p>Evidence useful.</p><a href="//{self.data["target_url"].split("//")[1]}">Own target</a>'
            '<a href="https://private.example.invalid/?secret=omit">Unrelated</a>').encode()
        row, static, _ = self.sources("uri-mention-actual", body)
        with patch("jobs.crawling.SafeFetcher.fetch", side_effect=AssertionError("No network")), CaptureQueriesContext(connection) as queries:
            result = self.candidate(row, static)
        self.assertFalse(any(source_fixtures.re.match(r"\s*(INSERT|UPDATE|DELETE)\b", item["sql"], source_fixtures.re.I) for item in queries))
        self.assertEqual(result["static"]["method"], REFERENCE_COLLECTION_METHOD)
        self.assertEqual(result["static"]["parser_method"], REFERENCE_METHOD)
        self.assertEqual(result["static"]["matching_target_count"], 1)
        self.assertFalse(result["static_coverage_complete"])
        self.assertEqual(result["state"], "incomparable_ambiguous_or_truncated_static_coverage")
        self.assertEqual(result["unlinked_or_lost_link"], "not_established")
        self.assertNotIn("secret=omit", json.dumps(result))
        self.assertNotIn("Unrelated", json.dumps(result))
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="viewer")
        with self.assertRaises(PermissionDenied): self.candidate(row, static)
