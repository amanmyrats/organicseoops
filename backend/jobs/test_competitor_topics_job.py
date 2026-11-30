from datetime import timedelta
from unittest.mock import patch

from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.adapters import ProviderResponse
from . import competitor_topics_job as topics
from . import test_competitor_topics_selection as fixtures
from .ai_usage import record_ai_attempt
from .models import AIUsageRecord, JobRun, JobStep
from .recovery import reconcile_stuck_competitor_synthesis
from .usage import reconcile_usage


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorTopicsJobTests(TransactionTestCase):
    setUp = fixtures.CompetitorTopicsSelectionTests.setUp
    queue = fixtures.CompetitorTopicsSelectionTests.queue
    transport = fixtures.CompetitorTopicsSelectionTests.transport
    collected = fixtures.CompetitorTopicsSelectionTests.collected
    input_data = fixtures.CompetitorTopicsSelectionTests.input_data

    def queued(self, source, key="topics-request", **changes):
        with patch("jobs.tasks.execute_competitor_topics_task.apply_async") as task:
            job = topics.queue_competitor_topics(project=self.project,actor=self.admin,
                data=self.input_data(source,**changes),idempotency_key=key)
        self.dispatch=task
        return job

    def response(self, structured=None):
        return ProviderResponse(text="PRIVATE RAW PROVIDER TEXT",structured=structured if structured is not None else
            {"topics":[{"label":"Unverified topic label","reference":"heading_0","quote":"Selected"}]},
            citations=(),request_id="fixture-request",response_id="fixture-response",input_tokens=40,output_tokens=20)

    def request(self, **kwargs):
        self.assertFalse(connection.in_atomic_block)
        job=JobRun.objects.get(handler=topics.HANDLER,status="running")
        self.assertEqual(job.steps.get().output,{"method":topics.METHOD,"state":"attempted"})
        self.assertEqual(job.ai_usage_record.status,"attempted")
        self.assertEqual(kwargs["output_schema"],topics.synthesis.OUTPUT_SCHEMA)
        self.assertIs(kwargs["web_search"],False); self.assertEqual(kwargs["timeout"],30)
        self.assertIn("untrusted source data",kwargs["prompt"]); kwargs["checkpoint"]()
        return self.response()

    def read(self, job, actor=None):
        return topics.read_competitor_topics(project=self.project,actor=actor or self.owner,job_id=job.pk)

    def execute(self, job, request=None):
        with patch("socket.create_connection",side_effect=AssertionError("No actual provider")):
            result=topics.execute_competitor_topics(job.pk,request=request or self.request)
        job.refresh_from_db(); return result

    def test_committed_unknown_recovery_never_replays_and_settles_exactly_once(self):
        source=self.collected("single-unknown"); job=self.queued(source)
        job.status="running"; job.save(update_fields=["status","updated_at"])
        step=JobStep.objects.create(job=job,sequence=1,name=topics.STAGE,status="running",output={"method":topics.METHOD,"state":"attempted"})
        record_ai_attempt(job=job,step=step)
        JobRun.objects.filter(pk=job.pk).update(updated_at=timezone.now()-timedelta(seconds=160))
        with patch("providers.adapters.create_response",side_effect=AssertionError("No replay")):
            self.assertEqual(reconcile_stuck_competitor_synthesis(),1)
            self.assertEqual(reconcile_stuck_competitor_synthesis(),0)
            self.assertFalse(self.execute(job,lambda **kwargs:self.fail("No replay")))
        self.assertEqual((job.status,job.error_category,job.usage.actual_units),("failed","request_outcome_unknown",1))
        self.assertEqual(job.ai_usage_record.status,"unknown"); self.assertFalse(job.artifacts.exists())
        self.assertEqual(reconcile_usage(),0)
        self.assertEqual(AIUsageRecord.objects.filter(job=job).count(),1)
