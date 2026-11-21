import json

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, TestCase

from .models import MembershipRole, OrganizationMembership, Project, ProjectFolder, ProjectMembership, ProjectOrganizerEntry
from .services import create_organization, create_project


class ProjectOrganizerTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = self.verified("organizer-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Organizer org")
        self.open = create_project(organization=self.organization, user=self.owner, name="Open project",
                                   canonical_origin="https://open.example.com")
        # A trial allows one project through create_project; the model is enough for the access rules under test.
        self.restricted = Project.objects.create(organization=self.organization, name="Restricted project",
                                                 canonical_origin="https://restricted.example.com",
                                                 access_restricted=True)
        self.member_user = users.create_user("organizer-member@example.com", password="test-password")
        self.member = OrganizationMembership.objects.create(
            organization=self.organization, user=self.member_user, role=MembershipRole.MEMBER)
        self.grant = ProjectMembership.objects.create(project=self.restricted, organization_membership=self.member)
        self.base = f"/api/organizations/{self.organization.pk}/project-organizer/"

    def verified(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def send(self, client, method, path, body=None):
        return getattr(client, method)(path, data=json.dumps(body or {}), content_type="application/json",
                                       HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def put_project(self, client, project, body):
        return self.send(client, "put", f"{self.base}projects/{project.pk}/", body)

    def test_member_loses_access_and_the_project_disappears_from_list_counts_and_puts(self):
        member = self.client_for(self.member_user)
        folder = self.send(member, "post", self.base + "folders/", {"name": "Clients"}).json()["folder"]["folder_id"]
        self.assertEqual(self.put_project(member, self.restricted, {"starred": True, "folder_id": folder}).status_code, 200)
        self.assertEqual(self.put_project(member, self.open, {"folder_id": folder}).status_code, 200)
        state = member.get(self.base).json()
        self.assertIn("no-store", member.get(self.base)["Cache-Control"])
        self.assertEqual(state["folders"], [{"folder_id": folder, "name": "Clients", "project_count": 2}])
        rows = {row["project_id"]: row for row in state["projects"]}
        self.assertEqual(rows[self.restricted.pk]["starred"], True)
        self.assertEqual(rows[self.open.pk]["folder_id"], folder)
        self.grant.delete()
        state = member.get(self.base).json()
        self.assertEqual([row["project_id"] for row in state["projects"]], [self.open.pk])
        self.assertEqual(state["folders"][0]["project_count"], 1)
        self.assertEqual(self.put_project(member, self.restricted, {"starred": False}).status_code, 404)
        self.assertEqual(ProjectOrganizerEntry.objects.filter(project=self.restricted).count(), 1)  # kept, never served

    def test_tenant_isolation_outsider_and_foreign_folder_are_rejected_alike(self):
        owner = self.client_for(self.owner)
        mine = self.send(owner, "post", self.base + "folders/", {"name": "Mine"}).json()["folder"]["folder_id"]
        outsider_user = self.verified("organizer-out@example.com")
        other_org = create_organization(user=outsider_user, name="Other organizer org")
        other = create_project(organization=other_org, user=outsider_user, name="Other project",
                               canonical_origin="https://other-organizer.example.com")
        outsider = self.client_for(outsider_user)
        self.assertEqual(outsider.get(self.base).status_code, 404)
        self.assertEqual(self.send(outsider, "post", self.base + "folders/", {"name": "x"}).status_code, 404)
        self.assertEqual(self.put_project(outsider, self.open, {"starred": True}).status_code, 404)
        # The outsider's own folder cannot be used on a project of another organization, nor mine on theirs.
        theirs = self.send(outsider, "post", f"/api/organizations/{other_org.pk}/project-organizer/folders/",
                           {"name": "Theirs"}).json()["folder"]["folder_id"]
        self.assertEqual(self.put_project(owner, self.open, {"folder_id": theirs}).status_code, 404)
        self.assertEqual(self.send(owner, "put", f"/api/organizations/{self.organization.pk}/project-organizer/"
                                   f"projects/{other.pk}/", {"starred": True}).status_code, 404)
        self.assertEqual(self.put_project(owner, self.open, {"folder_id": mine}).status_code, 200)
        self.assertFalse(ProjectOrganizerEntry.objects.filter(project=other).exists())

    def test_viewer_organises_privately_and_cannot_touch_another_members_folder(self):
        viewer_user = get_user_model().objects.create_user("organizer-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        owner, viewer = self.client_for(self.owner), self.client_for(viewer_user)
        folder = self.send(owner, "post", self.base + "folders/", {"name": "Owner only"}).json()["folder"]["folder_id"]
        self.assertEqual(self.put_project(owner, self.open, {"starred": True, "folder_id": folder}).status_code, 200)
        state = viewer.get(self.base).json()
        self.assertEqual(state["folders"], [])
        self.assertEqual(state["projects"][0]["starred"], False)
        self.assertEqual(self.put_project(viewer, self.open, {"folder_id": folder}).status_code, 404)
        self.assertEqual(self.send(viewer, "patch", f"{self.base}folders/{folder}/", {"name": "Taken"}).status_code, 404)
        self.assertEqual(self.send(viewer, "delete", f"{self.base}folders/{folder}/").status_code, 404)
        own = self.send(viewer, "post", self.base + "folders/", {"name": "Owner only"})  # same name, other member
        self.assertEqual(own.status_code, 201)
        self.assertEqual(self.put_project(viewer, self.open, {"starred": True}).json()["placement"],
                         {"project_id": self.open.pk, "starred": True, "folder_id": None})
        self.assertTrue(ProjectFolder.objects.filter(pk=folder, name="Owner only").exists())

    def test_folder_rules_unfile_on_delete_and_empty_rows_are_removed(self):
        owner = self.client_for(self.owner)
        first = self.send(owner, "post", self.base + "folders/", {"name": "Clients"}).json()["folder"]["folder_id"]
        self.assertEqual(self.send(owner, "post", self.base + "folders/", {"name": " clients "}).status_code, 409)
        for body in ({"name": "  "}, {"name": "x" * 61}, {"name": "bad\nname"}, {"name": 3}, {}, {"name": "a", "x": 1}):
            self.assertEqual(self.send(owner, "post", self.base + "folders/", body).status_code, 400, body)
        self.put_project(owner, self.open, {"folder_id": first})
        self.put_project(owner, self.restricted, {"folder_id": first, "starred": True})
        renamed = self.send(owner, "patch", f"{self.base}folders/{first}/", {"name": "Agencies"})
        self.assertEqual(renamed.json()["folder"]["name"], "Agencies")
        self.assertEqual(self.send(owner, "delete", f"{self.base}folders/{first}/").status_code, 200)
        placements = {row["project_id"]: row for row in owner.get(self.base).json()["projects"]}
        self.assertEqual((placements[self.open.pk]["starred"], placements[self.open.pk]["folder_id"]), (False, None))
        self.assertEqual((placements[self.restricted.pk]["starred"], placements[self.restricted.pk]["folder_id"]),
                         (True, None))
        self.assertFalse(ProjectOrganizerEntry.objects.filter(project=self.open).exists())
        self.put_project(owner, self.restricted, {"starred": False})
        self.assertFalse(ProjectOrganizerEntry.objects.filter(project=self.restricted).exists())
        for body in ({}, {"starred": "yes"}, {"folder_id": True}, {"folder_id": "1"}, {"other": 1}):
            self.assertEqual(self.put_project(owner, self.open, body).status_code, 400, body)
        for index in range(20):
            self.assertEqual(self.send(owner, "post", self.base + "folders/", {"name": f"F{index}"}).status_code, 201)
        self.assertEqual(self.send(owner, "post", self.base + "folders/", {"name": "One too many"}).status_code, 400)
        self.assertEqual(self.client_for(self.owner).post(self.base + "folders/", data="{}",
                                                           content_type="application/json").status_code, 403)

    def test_project_and_membership_deletion_remove_the_placements(self):
        owner = self.client_for(self.owner)
        member = self.client_for(self.member_user)
        folder = self.send(member, "post", self.base + "folders/", {"name": "Mine"}).json()["folder"]["folder_id"]
        self.put_project(owner, self.open, {"starred": True})
        self.put_project(member, self.open, {"starred": True, "folder_id": folder})
        self.assertEqual(ProjectOrganizerEntry.objects.filter(project=self.open).count(), 2)
        self.member.delete()
        self.assertEqual(ProjectOrganizerEntry.objects.filter(project=self.open).count(), 1)
        self.assertFalse(ProjectFolder.objects.exists())
        self.open.delete()
        self.assertFalse(ProjectOrganizerEntry.objects.filter(organization_membership__organization=self.organization,
                                                              starred=True).exists())
