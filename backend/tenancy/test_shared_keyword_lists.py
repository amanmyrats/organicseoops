import json

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, TestCase

from .deletion import _customer_deletion_order
from .models import MembershipRole, OrganizationMembership, SharedKeywordList
from .services import create_organization


class SharedKeywordListTests(TestCase):
    def setUp(self):
        self.owner = self.verified("lists-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Lists org")
        self.base = f"/api/organizations/{self.organization.pk}/keyword-lists/"

    def verified(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def member_with(self, email, role):
        user = get_user_model().objects.create_user(email, password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def send(self, client, method, path, body=None):
        return getattr(client, method)(path, data=json.dumps(body or {}), content_type="application/json",
                                       HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def test_roles_every_member_reads_and_only_viewers_cannot_write(self):
        owner = self.client_for(self.owner)
        created = self.send(owner, "post", self.base, {"name": "Core terms", "keywords": ["seo audit"]})
        self.assertEqual(created.status_code, 201)
        list_id = created.json()["list"]["list_id"]
        viewer = self.client_for(self.member_with("lists-viewer@example.com", MembershipRole.VIEWER))
        member = self.client_for(self.member_with("lists-member@example.com", MembershipRole.MEMBER))
        reading = viewer.get(self.base)
        self.assertEqual(reading.status_code, 200)
        self.assertIn("no-store", reading["Cache-Control"])
        self.assertEqual(reading.json()["lists"][0]["keywords"], ["seo audit"])
        self.assertEqual(viewer.get(f"{self.base}{list_id}/").status_code, 200)
        self.assertEqual(self.send(viewer, "post", self.base, {"name": "Nope"}).status_code, 403)
        self.assertEqual(self.send(viewer, "patch", f"{self.base}{list_id}/", {"name": "Nope"}).status_code, 403)
        self.assertEqual(self.send(viewer, "delete", f"{self.base}{list_id}/").status_code, 403)
        self.assertEqual(self.send(member, "patch", f"{self.base}{list_id}/",
                                   {"keywords": ["rank tracker"]}).json()["list"]["keywords"], ["rank tracker"])
        self.assertEqual(self.send(member, "delete", f"{self.base}{list_id}/").status_code, 200)
        self.assertFalse(SharedKeywordList.objects.exists())

    def test_tenant_isolation_outsider_and_foreign_list_get_the_same_404(self):
        owner = self.client_for(self.owner)
        mine = self.send(owner, "post", self.base, {"name": "Mine", "keywords": ["a"]}).json()["list"]["list_id"]
        outsider_user = self.verified("lists-out@example.com")
        other_org = create_organization(user=outsider_user, name="Other lists org")
        other_base = f"/api/organizations/{other_org.pk}/keyword-lists/"
        outsider = self.client_for(outsider_user)
        self.assertEqual(outsider.get(self.base).status_code, 404)
        self.assertEqual(self.send(outsider, "post", self.base, {"name": "x"}).status_code, 404)
        self.assertEqual(outsider.get(f"{self.base}{mine}/").status_code, 404)
        # Their own organization's path cannot reach my list id either.
        self.assertEqual(outsider.get(f"{other_base}{mine}/").status_code, 404)
        self.assertEqual(self.send(outsider, "patch", f"{other_base}{mine}/", {"name": "Hijack"}).status_code, 404)
        self.assertEqual(self.send(outsider, "delete", f"{other_base}{mine}/").status_code, 404)
        self.assertEqual(outsider.get(other_base).json()["lists"], [])
        self.assertEqual(SharedKeywordList.objects.get(pk=mine).name, "Mine")

    def test_names_keywords_and_limits_are_validated(self):
        owner = self.client_for(self.owner)
        first = self.send(owner, "post", self.base, {"name": "  Brand   terms ", "keywords": [" Seo  Audit ", "seo audit", "SEO AUDIT", "link tool"]})
        self.assertEqual(first.json()["list"]["name"], "Brand terms")
        self.assertEqual(first.json()["list"]["keywords"], ["Seo Audit", "link tool"])
        self.assertEqual(first.json()["list"]["keyword_count"], 2)
        self.assertEqual(self.send(owner, "post", self.base, {"name": "brand TERMS"}).status_code, 409)
        for body in ({"name": "  "}, {"name": "x" * 61}, {"name": "bad\x00name"}, {"name": 3}, {},
                     {"name": "a", "extra": 1}, {"name": "a", "keywords": "seo"}, {"name": "a", "keywords": [1]},
                     {"name": "a", "keywords": ["site:example.com"]}, {"name": "a", "keywords": ["x" * 201]},
                     {"name": "a", "keywords": [""]}, {"name": "a", "keywords": [f"k{i}" for i in range(201)]}):
            self.assertEqual(self.send(owner, "post", self.base, body).status_code, 400, body)
        full = self.send(owner, "post", self.base, {"name": "full", "keywords": [f"k{i}" for i in range(200)]})
        self.assertEqual(full.json()["list"]["keyword_count"], 200)
        list_id = first.json()["list"]["list_id"]
        for body in ({}, {"keywords": [None]}, {"other": 1}):
            self.assertEqual(self.send(owner, "patch", f"{self.base}{list_id}/", body).status_code, 400, body)
        self.assertEqual(self.send(owner, "patch", f"{self.base}{list_id}/", {"name": "FULL"}).status_code, 409)
        renamed = self.send(owner, "patch", f"{self.base}{list_id}/", {"name": "BRAND terms"})
        self.assertEqual(renamed.json()["list"]["name"], "BRAND terms")
        self.assertEqual(renamed.json()["list"]["keywords"], ["Seo Audit", "link tool"])  # untouched by a rename
        for index in range(18):
            self.assertEqual(self.send(owner, "post", self.base, {"name": f"L{index}"}).status_code, 201)
        self.assertEqual(self.send(owner, "post", self.base, {"name": "One too many"}).status_code, 400)
        self.assertEqual(owner.get(f"{self.base}999999/").status_code, 404)
        self.assertEqual(self.client_for(self.owner).post(self.base, data="{}", content_type="application/json").status_code, 403)

    def test_deleting_the_organization_deletes_its_lists_only(self):
        other_owner = self.verified("lists-other-owner@example.com")
        other_org = create_organization(user=other_owner, name="Keeps its lists")
        SharedKeywordList.objects.create(organization=self.organization, name="Gone", keywords=["a"])
        SharedKeywordList.objects.create(organization=other_org, name="Stays", keywords=["b"])
        # Customer-data deletion walks the ownership map (the organization row itself is retained as a shell).
        scope = {model._meta.label: path for model, path in _customer_deletion_order()}
        self.assertEqual(scope["tenancy.SharedKeywordList"], "organization_id")
        SharedKeywordList.objects.filter(**{scope["tenancy.SharedKeywordList"]: self.organization.pk}).delete()
        self.assertEqual(list(SharedKeywordList.objects.values_list("name", flat=True)), ["Stays"])
