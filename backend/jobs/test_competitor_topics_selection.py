from datetime import timedelta
from hashlib import sha256
import json
from unittest.mock import patch

from django.db import connection
from django.test import override_settings, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as collection, competitor_topics_source as source, competitor_topics_selection as selection
from . import test_competitor_headings_synthesis_selection as fixtures
from .models import AIUsageRecord, Artifact, JobRun, UsageReservation
from .services import _snapshot


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorTopicsSelectionTests(TransactionTestCase):
    setUp = fixtures.CompetitorHeadingsSynthesisSelectionTests.setUp
    queue = fixtures.CompetitorHeadingsSynthesisSelectionTests.queue
    transport = fixtures.CompetitorHeadingsSynthesisSelectionTests.transport
    collected = fixtures.CompetitorHeadingsSynthesisSelectionTests.collected

    def input_data(self, job, **changes):
        return {"job_id":job.pk, "ai_processing_permission":True, "model_id":self.model.pk,
            "account_id":self.account.pk, "max_output_tokens":512, "max_cost_usd":"0.010000", "allow_free":False, **changes}

    def select(self, job, **changes):
        return selection.selection_snapshot(self.project, self.admin, self.input_data(job, **changes))

    def test_one_genuine_source_compact_hashed_configuration_no_writes_keys_provider_or_reservation(self):
        job = self.collected("topic-model", '<h1>İlk topic</h1><p>private-contact@example.invalid</p>'.encode())
        reservations = list(UsageReservation.objects.values())
        connection.queries_log.clear()
        with (patch("providers.services.resolve_provider_secret", side_effect=AssertionError("No key")),
            patch("providers.adapters.create_response", side_effect=AssertionError("No provider")),
            patch("socket.getaddrinfo", side_effect=AssertionError("No DNS")),
            patch("socket.create_connection", side_effect=AssertionError("No egress")), CaptureQueriesContext(connection) as queries):
            model, account, config, packet = self.select(job)
        self.assertGreater(len(queries),0); self.assertLess(len(queries),connection.queries_log.maxlen)
        self.assertFalse(any(row["sql"].lstrip().upper().startswith(("INSERT","UPDATE","DELETE")) for row in queries))
        self.assertEqual((model.pk, account.pk, config["method"], config["source_method"]),
            (self.model.pk,self.account.pk,selection.METHOD,source.METHOD))
        self.assertEqual(config["source_selection_digest"],packet["selection_digest"])
        self.assertEqual(config["prompt_sha256"],sha256(source.INSTRUCTIONS.encode()).hexdigest())
        self.assertEqual(config["output_schema_sha256"],sha256(collection._encode(source.OUTPUT_SCHEMA)).hexdigest())
        self.assertEqual(config["estimated_max_cost_usd"],"0.004480")
        self.assertEqual(_snapshot(config),config); self.assertLess(len(json.dumps(config).encode()),4096)
        for private in ("İlk topic", "private-contact", "secret_reference", "OPENAI_API_KEY", self.owner.email, '"prompt":'):
            self.assertNotIn(private,json.dumps(config))
        self.assertEqual(JobRun.objects.count(),1); self.assertFalse(AIUsageRecord.objects.exists())
        self.assertEqual(list(UsageReservation.objects.values()),reservations)
        owner_config = selection.selection_snapshot(self.project,self.owner,self.input_data(job))[2]
        self.assertEqual(config["source_selection_digest"],owner_config["source_selection_digest"])
        self.assertEqual(config["source_metadata_sha256"],owner_config["source_metadata_sha256"])
        self.assertNotEqual(config["caller_source_sha256"],owner_config["caller_source_sha256"])
        artifact = job.artifacts.get(); Artifact.objects.filter(pk=artifact.pk).update(created_at=artifact.created_at+timedelta(microseconds=1))
        self.assertNotEqual(self.select(job)[2]["source_metadata_sha256"],config["source_metadata_sha256"])
        packet["observation"]["collection"]["evidence"]["headings"][0]["text"] = "Changed"
        self.assertEqual(self.select(job)[3]["observation"]["collection"]["evidence"]["headings"][0]["text"],"İlk topic")
