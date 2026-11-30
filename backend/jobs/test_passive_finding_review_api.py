import json

from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import Project
from . import test_passive_finding_reviews as fixtures
from .models import Opportunity


class PriorityApiChecks:
    def prepared(self):
        cache.clear()
        job = self.collected(); finding = self.record(job)[0]
        self.client = Client(enforce_csrf_checks=True); self.client.force_login(self.owner)
        self.client.get("/_allauth/browser/v1/auth/session", secure=True)
        self.csrf = self.client.cookies["csrftoken"].value
        self.path = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/{self.prefix}/{job.pk}/findings/{finding.pk}/priority/"
        self.body = dict(source_sha256=self.review_source(job, finding)["source_sha256"], expected_revision=0,
            priority="unprioritized", estimated_effort="unknown", business_relevance="unknown", reason="Inspect this dated literal fact")
        return job, finding

    def post_priority(self, **changes):
        return self.client.post(self.path, json.dumps({**self.body, **changes}), content_type="application/json", secure=True,
            HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")

    def test_methods_csrf_exact_json_digest_revision_roles_tenants_and_fixed_family(self):
        job, finding = self.prepared()
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        self.assertEqual(self.client.post(self.path, json.dumps(self.body), content_type="application/json", secure=True).status_code, 403)
        for method in ("HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"):
            result = self.client.generic(method, self.path, b"{}", content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")
            self.assertEqual((result.status_code, result["Allow"]), (405, "GET, POST"))
        self.assertEqual(self.client.get(self.path + "?family=tls", secure=True).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        for body in ("{", "[]", "null", '{"source_sha256":NaN}', '{"source_sha256":"a","source_sha256":"b"}',
            json.dumps({**self.body, "actor_id": self.owner.pk}), " " * 2049):
            response = self.client.post(self.path, body, content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")
            self.assertEqual(response.status_code, 409, response.content)
        for changes in ({"source_sha256": True}, {"expected_revision": True}, {"priority": []}, {"reason": " "}):
            self.assertEqual(self.post_priority(**changes).status_code, 409)
        self.assertEqual(self.post_priority(source_sha256="a" * 64).status_code, 403)
        for actor, expected in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor)
            self.assertEqual(client.get(self.path, secure=True).status_code, expected)
        for prefix in ("passive-headers", "passive-resources", "passive-tls", "passive-redirects", "passive-redirect-chain"):
            if prefix != self.prefix:
                self.assertEqual(self.client.get(self.path.replace(self.prefix, prefix), secure=True).status_code, 403)
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://other.example.invalid")
        self.assertEqual(self.client.get(self.path.replace(f"projects/{self.project.pk}/", f"projects/{other.pk}/"), secure=True).status_code, 403)
        self.assertEqual(self.client.get(self.path.replace(f"findings/{finding.pk}/", "findings/9007199254740991/"), secure=True).status_code, 403)
        self.assertFalse(Opportunity.objects.exists())


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}),
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-priority-api"}})
class HeaderPriorityApiTests(PriorityApiChecks, TransactionTestCase):
    setUp = fixtures.HeaderPriorityTests.setUp
    verified = fixtures.HeaderPriorityTests.verified
    queue = fixtures.HeaderPriorityTests.queue
    transport = fixtures.HeaderPriorityTests.transport
    collected = fixtures.HeaderPriorityTests.collected
    record = fixtures.HeaderPriorityTests.record
    review_source = fixtures.HeaderPriorityTests.review_source
    source = staticmethod(fixtures.HeaderPriorityTests.source)
    family = "header"; prefix = "passive-headers"


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}),
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-priority-api"}})
class ResourcePriorityApiTests(PriorityApiChecks, TransactionTestCase):
    setUp = fixtures.ResourcePriorityTests.setUp
    verified = fixtures.ResourcePriorityTests.verified
    queue = fixtures.ResourcePriorityTests.queue
    transport = fixtures.ResourcePriorityTests.transport
    collected = fixtures.ResourcePriorityTests.collected
    record = fixtures.ResourcePriorityTests.record
    review_source = fixtures.ResourcePriorityTests.review_source
    source = staticmethod(fixtures.ResourcePriorityTests.source)
    family = "resource"; prefix = "passive-resources"


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}),
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-priority-api"}})
class TLSPriorityApiTests(PriorityApiChecks, TransactionTestCase):
    setUp = fixtures.TLSPriorityTests.setUp
    verified = fixtures.TLSPriorityTests.verified
    queue = fixtures.TLSPriorityTests.queue
    transport = fixtures.TLSPriorityTests.transport
    collected = fixtures.TLSPriorityTests.collected
    record = fixtures.TLSPriorityTests.record
    review_source = fixtures.TLSPriorityTests.review_source
    source = staticmethod(fixtures.TLSPriorityTests.source)
    family = "tls"; prefix = "passive-tls"


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}),
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-priority-api"}})
class RedirectPriorityApiTests(PriorityApiChecks, TransactionTestCase):
    setUp = fixtures.RedirectPriorityTests.setUp
    verified = fixtures.RedirectPriorityTests.verified
    queue = fixtures.RedirectPriorityTests.queue
    transport = fixtures.RedirectPriorityTests.transport
    collected = fixtures.RedirectPriorityTests.collected
    record = fixtures.RedirectPriorityTests.record
    review_source = fixtures.RedirectPriorityTests.review_source
    source = staticmethod(fixtures.RedirectPriorityTests.source)
    WIRE = fixtures.RedirectPriorityTests.WIRE
    family = "redirect"; prefix = "passive-redirects"


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"text/plain", "application/json"}),
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "passive-priority-api"}})
class RedirectChainPriorityApiTests(PriorityApiChecks, TransactionTestCase):
    setUp = fixtures.RedirectChainPriorityTests.setUp
    verified = fixtures.RedirectChainPriorityTests.verified
    queue = fixtures.RedirectChainPriorityTests.queue
    collected = fixtures.RedirectChainPriorityTests.collected
    record = fixtures.RedirectChainPriorityTests.record
    review_source = fixtures.RedirectChainPriorityTests.review_source
    source = staticmethod(fixtures.RedirectChainPriorityTests.source)
    family = "redirect_chain"; prefix = "passive-redirect-chain"
