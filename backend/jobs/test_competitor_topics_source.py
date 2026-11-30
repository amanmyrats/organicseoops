from copy import deepcopy
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_topics_source as source, competitor_synthesis as synthesis
from . import test_competitor_headings_comparison as fixtures, test_competitor_collection as root_fixtures


def topics(**changes):
    return {"topics":[{"label":"Unverified selected-heading hypothesis", "reference":"heading_0", "quote":"Selected", **changes}]}


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorTopicsSourceTests(TransactionTestCase):
    setUp = fixtures.CompetitorHeadingsComparisonTests.setUp
    queue = fixtures.CompetitorHeadingsComparisonTests.queue
    transport = fixtures.CompetitorHeadingsComparisonTests.transport
    collected = fixtures.CompetitorHeadingsComparisonTests.collected
    revoke = root_fixtures.CompetitorCollectionTests.revoke

    def source(self, job, **changes):
        return source.read_competitor_topics_source(**{**dict(project=self.project, actor=self.admin,
            job_id=job.pk, ai_processing_permission=True), **changes})

    def test_existing_source_prompt_caps_and_input_schema_are_not_provider_or_model_authority(self):
        job=self.collected("caps")
        with patch.object(synthesis,"MAX_PROMPT_BYTES",1), self.assertRaises(ValidationError): self.source(job)
        with patch.object(synthesis,"MAX_SOURCE_BYTES",1), self.assertRaises(ValidationError): self.source(job)
        from . import services
        self.assertNotIn(source.METHOD,services.METHOD_VERSIONS.values())
        copied=deepcopy(source.OUTPUT_SCHEMA); copied["properties"]["topics"]["items"]["properties"]["reference"]["enum"].append("fake")
        self.assertNotIn("fake",source.REFERENCES)
