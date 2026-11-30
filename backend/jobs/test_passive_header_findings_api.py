import json

from django.db import transaction
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, Project, ProjectMembership
from . import passive_header_api as api
from . import passive_header_collection as collector
from . import test_passive_header_api as fixtures
from .models import Finding, JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "header-findings-api"}})
class HeaderFindingApiTests(TransactionTestCase):
    setUp = fixtures.PassiveHeaderApiTests.setUp
    verified = fixtures.PassiveHeaderApiTests.verified
    transport = fixtures.PassiveHeaderApiTests.transport
    post = fixtures.PassiveHeaderApiTests.post
    command = fixtures.PassiveHeaderApiTests.command

    def collected(self, wire=None):
        job_id = self.post(data=self.command()).json()["job"]["id"]
        self.assertTrue(collector.execute_passive_header_collection(job_id, fetcher=self.transport(wire=wire)))
        self.suffix = f"{job_id}/findings/"
        self.path = self.base + self.suffix
        return job_id

    def save(self, digest):
        return self.post(self.suffix, {"candidate_digest": digest})

    def test_methods_csrf_strict_json_digest_query_and_scope(self):
        self.collected()
        expected = self.client.get(self.path, secure=True).json()["candidate_digest"]
        self.assertEqual(Client().get(self.path, secure=True).status_code, 401)
        self.assertEqual(self.client.post(self.path, json.dumps({"candidate_digest": expected}), content_type="application/json", secure=True).status_code, 403)
        for method in ("HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"):
            response = self.client.generic(method, self.path, b"{}", content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")
            self.assertEqual(response.status_code, 405, response.content)
            self.assertEqual(response["Allow"], "GET, POST")
        self.assertEqual(self.client.get(self.path + "?family=tls", secure=True).status_code, 400)
        self.assertEqual(self.post(self.suffix + "?extra=x", {"candidate_digest": expected}).status_code, 400)
        self.assertEqual(self.client.generic("GET", self.path, b"{}", content_type="application/json", secure=True).status_code, 400)
        for body in ('{', '[]', 'null', '{"candidate_digest":NaN}', '{"candidate_digest":"a","candidate_digest":"b"}',
            json.dumps({"candidate_digest": expected, "actor_id": self.owner.pk}), ' ' * 2049):
            response = self.client.post(self.path, body, content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")
            self.assertEqual(response.status_code, 409, response.content)
        for value, status in ((True, 409), (1, 409), ("A" * 64, 409), ("a" * 64, 403)):
            self.assertEqual(self.save(value).status_code, status)
        self.assertFalse(Finding.objects.exists())
        # Digest of a different inspected report is not authority for the original.
        report = self.client.get(self.path, secure=True).json()["candidates"]
        report["job_id"] += 1
        self.assertEqual(self.save(api._digest(report)).status_code, 403)
        foreign = self.path.replace(f"projects/{self.project.pk}/", "projects/9007199254740991/")
        self.assertEqual(self.client.get(foreign, secure=True).status_code, 404)

    def test_current_roles_restricted_tenants_original_family_and_unavailable_evidence(self):
        Project.objects.filter(pk=self.project.pk).update(access_restricted=True)
        job_id = self.collected()
        for actor, status in ((self.member, 403), (self.outsider, 404)):
            client = Client(); client.force_login(actor)
            self.assertEqual(client.get(self.path, secure=True).status_code, 404)
            self.assertEqual(client.post(self.path, json.dumps({"candidate_digest": "a" * 64}), content_type="application/json", secure=True).status_code, 404)
        other = Project.objects.create(organization=self.organization, name="Other", canonical_origin="https://other.example.invalid")
        self.assertEqual(self.client.get(self.path.replace(f"projects/{self.project.pk}/", f"projects/{other.pk}/"), secure=True).status_code, 403)
        OrganizationMembership.objects.filter(organization=self.organization, user=self.member).update(role="admin")
        client = Client(); client.force_login(self.member)
        self.assertEqual(client.get(self.path, secure=True).status_code, 404)
        ProjectMembership.objects.create(project=self.project, organization_membership=OrganizationMembership.objects.get(
            organization=self.organization, user=self.member))
        self.assertEqual(client.get(self.path, secure=True).status_code, 200)
        for changes, status in (({"status": "failed"}, 403), ({"handler": "collect_passive_tls"}, 403),
            ({"handler": "collect_passive_resources"}, 403), ({"handler": "collect_passive_redirects"}, 403), ({"output": {}}, 409)):
            with transaction.atomic():
                JobRun.objects.filter(pk=job_id).update(**changes)
                self.assertEqual(self.client.get(self.path, secure=True).status_code, status)
                transaction.set_rollback(True)
        self.assertFalse(Finding.objects.exists())
