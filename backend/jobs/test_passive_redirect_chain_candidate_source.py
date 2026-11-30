from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, Project, ProjectMembership
from . import passive_header_collection as lifecycle
from . import passive_redirect_chain_collection as collector
from . import passive_redirect_chain_candidate_source as source
from . import test_passive_redirect_chain_collection as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class CurrentRedirectChainCandidateTests(TransactionTestCase):
    setUp = fixtures.PassiveRedirectChainCollectionTests.setUp
    verified = fixtures.PassiveRedirectChainCollectionTests.verified
    queue = fixtures.PassiveRedirectChainCollectionTests.queue
    transport = fixtures.PassiveRedirectChainCollectionTests.transport

    def collected(self, key="chain-candidates"):
        job = self.queue(key); fetcher, self.connections, self.responses, *_ = self.transport()
        with patch("socket.create_connection", side_effect=AssertionError("No real network")):
            self.assertTrue(collector.execute_passive_redirect_chain_collection(job.pk, fetcher=fetcher))
        job.refresh_from_db(); return job

    def read(self, job, **changes):
        return source.current_redirect_chain_candidates(**{**dict(project=self.project, actor=self.owner, job_id=job.pk), **changes})

    def test_restricted_independent_caller_and_original_actor_source_authority_remain_separate(self):
        membership = OrganizationMembership.objects.get(organization=self.organization, user=self.member)
        OrganizationMembership.objects.filter(pk=membership.pk).update(role="admin")
        Project.objects.filter(pk=self.project.pk).update(access_restricted=True); self.project.refresh_from_db()
        job = self.collected()
        with patch.object(lifecycle, "_read_metadata", side_effect=AssertionError("No restricted premature full pin")), self.assertRaises(PermissionDenied): self.read(job, actor=self.member)
        ProjectMembership.objects.create(project=self.project, organization_membership=membership)
        self.assertEqual(self.read(job, actor=self.member)["binding"]["actor_id"], self.owner.pk)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.owner).update(role="member")
        with self.assertRaises(PermissionDenied): self.read(job, actor=self.member)
