from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_collection as lifecycle, competitor_destination_inventory as inventory
from . import test_competitor_reference_structure as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/html", "text/plain", "application/json", "application/zip"}))
class CompetitorDestinationInventoryTests(TransactionTestCase):
    setUp = fixtures.CompetitorReferenceStructureTests.setUp
    transport = fixtures.CompetitorReferenceStructureTests.transport
    fetcher = fixtures.CompetitorReferenceStructureTests.fetcher
    collected = fixtures.CompetitorReferenceStructureTests.collected
    HTML = fixtures.CompetitorReferenceStructureTests.HTML

    def pair(self):
        return (self.collected("/selected/a", b'<a href="/selected/b">B</a><a href="/selected/b">Again</a>'
            b'<a href="/selected/b/">Slash</a><a href="/selected/%62">Encoded</a><a href="/selected/B">Case</a>', "inventory-a"),
            self.collected("/selected/b", b'<a href="/selected/a">A</a>', "inventory-b"))

    def read(self, first, second, actor=None):
        return inventory.read_competitor_destination_inventory(project=self.project, actor=actor or self.admin,
            first_job_id=first.pk, second_job_id=second.pk)

    def test_closed_packet_cap_and_original_private_integrity_losses_withhold_inventory(self):
        first, second = self.pair()
        with patch.object(inventory, "MAX_RESULT_BYTES", 1), self.assertRaises(ValidationError): self.read(first, second)
        read = lifecycle.read_project_artifact
        with patch.object(lifecycle, "read_project_artifact", side_effect=lambda **kwargs: read(**kwargs) + b" "), self.assertRaises(ValidationError):
            self.read(first, second)
        self.assertLessEqual(len(lifecycle._encode(self.read(first, second))), inventory.MAX_RESULT_BYTES)
