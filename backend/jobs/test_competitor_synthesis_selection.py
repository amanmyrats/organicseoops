from decimal import Decimal
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied
from django.test import override_settings, TransactionTestCase
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from providers.models import AIModelCapability
from providers.services import configure_model, create_provider, create_provider_account
from . import competitor_synthesis_job as selection
from . import test_competitor_comparison as fixtures
from .models import JobCancellation


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorSynthesisSelectionTests(TransactionTestCase):
    queue = fixtures.CompetitorComparisonTests.queue
    transport = fixtures.CompetitorComparisonTests.transport
    collected = fixtures.CompetitorComparisonTests.collected

    def setUp(self):
        fixtures.CompetitorComparisonTests.setUp(self)
        self.operator = get_user_model().objects.create_superuser("synthesis-operator@example.invalid", "test-password")
        self.provider = create_provider(actor=self.operator, key="synthesis-model", name="Configured provider", kind="openai", enabled=True)
        self.account = create_provider_account(actor=self.operator, provider=self.provider,
            label="Platform fixture", secret_reference="env:OPENAI_API_KEY")
        self.model = configure_model(actor=self.operator, provider=self.provider, identifier="selected-model", name="Selected model",
            capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT, AIModelCapability.REASONING],
            context_window=32768, max_output_tokens=2048, capability_source="https://provider.example.invalid/models",
            capabilities_verified_at=timezone.now(), enabled=True, input_price_usd_per_million=Decimal("0.1250"),
            output_price_usd_per_million=Decimal("2.5000"), pricing_source="https://provider.example.invalid/prices",
            pricing_verified_at=timezone.now(), access_tier="standard")

    def input_data(self, before, after, **changes):
        return {"previous_job_id": before.pk, "current_job_id": after.pk, "ai_processing_permission": True,
            "model_id": self.model.pk, "account_id": self.account.pk, "max_output_tokens": 512,
            "max_cost_usd": "0.010000", "allow_free": False, **changes}

    def select(self, before, after, **changes):
        return selection.selection_snapshot(self.project, self.admin, self.input_data(before, after, **changes))

    def test_first_original_cancellation_during_last_second_source_read_withholds_model_selection(self):
        before = self.collected("selection-cancel-before"); after = self.collected("selection-cancel-after")
        source, rows = selection.collection._read_source, selection._model_rows
        completed, injected = [False], [False]
        def final_rows(*args, **kwargs):
            result = rows(*args, **kwargs); completed[0] = True; return result
        def final_source(job, *args, **kwargs):
            result = source(job, *args, **kwargs)
            if completed[0] and job.pk == after.pk and not injected[0]:
                JobCancellation.objects.create(job=before, requested_by=self.owner)
                injected[0] = True
            return result
        denied = False
        with patch.object(selection, "_model_rows", side_effect=final_rows), patch.object(selection.collection, "_read_source", side_effect=final_source):
            try: self.select(before, after)
            except PermissionDenied: denied = True
        self.assertTrue(injected[0])
        self.assertTrue(denied, "A model selection was returned after its first original source was cancelled during the final second read.")
