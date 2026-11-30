from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.test import override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, ProjectOriginVerification
from . import passive_http_redirect_collection as http
from . import passive_redirect_collection as https
from . import passive_scheme_comparison as comparison
from . import test_passive_http_redirect_collection as fixtures


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json", "application/zip"}))
class PassiveSchemeComparisonTests(TransactionTestCase):
    verified = fixtures.PassiveHTTPRedirectCollectionTests.verified
    transport = fixtures.PassiveHTTPRedirectCollectionTests.transport

    def setUp(self):
        fixtures.PassiveHTTPRedirectCollectionTests.setUp(self)
        self.https_verification = self.verified(self.https_origin)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")

    def collected(self, family, key, *, path="/public", actor=None, wire=None):
        source = http if family == "http" else https
        data = {"url": (self.project.canonical_origin if family == "http" else self.https_origin) + path,
            "observations": ["http_response_location" if family == "http" else "response_location"], "collection_permission": True}
        queue = source.queue_passive_http_redirect_collection if family == "http" else source.queue_passive_redirect_collection
        execute = source.execute_passive_http_redirect_collection if family == "http" else source.execute_passive_redirect_collection
        job = queue(project=self.project, actor=actor or self.owner, data=data, idempotency_key=key)
        fetcher = self.transport(wire=wire or b"HTTP/1.1 200 OK\r\nLocation: https://security.example.com/different?secret=value\r\n\r\nprivate")
        with patch("socket.create_connection", side_effect=AssertionError("No real egress")):
            self.assertTrue(execute(job.pk, fetcher=fetcher))
        self.connection.request.assert_called_once(); job.refresh_from_db()
        self.assertEqual(job.status, "succeeded", job.error_category)
        return job

    def compare(self, first, second, **changes):
        return comparison.compare_http_https_observations(**{**dict(project=self.project, actor=self.owner,
            http_job_id=first.pk, https_job_id=second.pk), **changes})

    def test_current_source_loss_during_final_pair_metadata_read_withholds_both_originals(self):
        first = self.collected("http", "final-http"); second = self.collected("https", "final-https")
        metadata = comparison._metadata
        for verification in (self.verification, self.https_verification):
            with transaction.atomic():
                calls = 0
                def late(*args, **kwargs):
                    nonlocal calls
                    value = metadata(*args, **kwargs); calls += 1
                    if calls == 4: ProjectOriginVerification.objects.filter(pk=verification.pk).update(challenge_digest="f" * 64)
                    return value
                with patch.object(comparison, "_metadata", side_effect=late), self.assertRaises(PermissionDenied): self.compare(first, second)
                self.assertEqual(calls, 4); transaction.set_rollback(True)
