import json

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.test import Client, TestCase

from jobs.models import (CrawlRun, JobRun, JobStatus, SiteHealthSnapshot, TechnicalDiagnosticsSnapshot,
                         TrackedKeyword)

from .deletion import _customer_deletion_order
from .models import (MembershipRole, OrganizationMembership, Portfolio, PortfolioProject, Project,
                     ProjectMembership)
from .services import create_organization, create_project


class PortfolioTests(TestCase):
    def setUp(self):
        self.owner = self.verified("portfolio-owner@example.com")
        self.organization = create_organization(user=self.owner, name="Portfolio org")
        self.open = create_project(organization=self.organization, user=self.owner, name="Open project",
                                   canonical_origin="https://open-portfolio.example.com")
        # A trial allows one project through create_project; the model is enough for the access rules under test.
        self.restricted = Project.objects.create(organization=self.organization, name="Restricted project",
                                                 canonical_origin="https://restricted-portfolio.example.com",
                                                 access_restricted=True)
        self.base = f"/api/organizations/{self.organization.pk}/portfolios/"

    def verified(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def member_with(self, email, role):
        user = get_user_model().objects.create_user(email, password="test-password")
        membership = OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user, membership

    def client_for(self, user):
        client = Client(enforce_csrf_checks=True)
        client.force_login(user)
        client.get("/_allauth/browser/v1/auth/session")
        return client

    def send(self, client, method, path, body=None):
        return getattr(client, method)(path, data=json.dumps(body or {}), content_type="application/json",
                                       HTTP_X_CSRFTOKEN=client.cookies["csrftoken"].value)

    def snapshot(self, project, score, band):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=self.owner,
                                    handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"],
                                                                          "page_limit": 5},
                                    config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        for step in (JobStatus.RUNNING, JobStatus.SUCCEEDED):
            job.status = step
            job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=0, pages_observed=0, discovery={})
        diagnostics = TechnicalDiagnosticsSnapshot.objects.create(
            crawl_run=run, project=project, input_hash="0" * 64, method_version="diagnostics-test",
            ruleset_version="test", output={"test": True})
        return SiteHealthSnapshot.objects.create(crawl_run=run, project=project, diagnostics=diagnostics,
                                                 method_version="test-method", score=score, band=band,
                                                 coverage={"state": "complete_for_crawl_scope"}, areas={"test": 1})

    def test_roles_every_member_reads_and_only_viewers_cannot_write(self):
        owner = self.client_for(self.owner)
        created = self.send(owner, "post", self.base, {"name": "Clients", "project_ids": [self.open.pk]})
        self.assertEqual(created.status_code, 201)
        portfolio_id = created.json()["portfolio"]["portfolio_id"]
        self.assertEqual(created.json()["portfolio"]["project_ids"], [self.open.pk])
        viewer = self.client_for(self.member_with("portfolio-viewer@example.com", MembershipRole.VIEWER)[0])
        member = self.client_for(self.member_with("portfolio-member@example.com", MembershipRole.MEMBER)[0])
        reading = viewer.get(self.base)
        self.assertEqual(reading.status_code, 200)
        self.assertIn("no-store", reading["Cache-Control"])
        self.assertEqual(reading.json()["portfolios"][0]["name"], "Clients")
        self.assertEqual(viewer.get(f"{self.base}{portfolio_id}/").status_code, 200)
        self.assertEqual(viewer.get(f"{self.base}{portfolio_id}/summary/").status_code, 200)
        self.assertEqual(self.send(viewer, "post", self.base, {"name": "Nope"}).status_code, 403)
        self.assertEqual(self.send(viewer, "patch", f"{self.base}{portfolio_id}/", {"name": "Nope"}).status_code, 403)
        self.assertEqual(self.send(viewer, "delete", f"{self.base}{portfolio_id}/").status_code, 403)
        renamed = self.send(member, "patch", f"{self.base}{portfolio_id}/", {"name": "Key clients"})
        self.assertEqual(renamed.json()["portfolio"]["name"], "Key clients")
        self.assertEqual(self.send(member, "delete", f"{self.base}{portfolio_id}/").status_code, 200)
        self.assertFalse(Portfolio.objects.exists())

    def test_tenant_isolation_outsider_foreign_portfolio_and_foreign_project_get_404(self):
        owner = self.client_for(self.owner)
        mine = self.send(owner, "post", self.base, {"name": "Mine"}).json()["portfolio"]["portfolio_id"]
        outsider_user = self.verified("portfolio-out@example.com")
        other_org = create_organization(user=outsider_user, name="Other portfolio org")
        other_project = create_project(organization=other_org, user=outsider_user, name="Other project",
                                       canonical_origin="https://other-portfolio.example.com")
        other_base = f"/api/organizations/{other_org.pk}/portfolios/"
        outsider = self.client_for(outsider_user)
        self.assertEqual(outsider.get(self.base).status_code, 404)
        self.assertEqual(self.send(outsider, "post", self.base, {"name": "x"}).status_code, 404)
        self.assertEqual(outsider.get(f"{self.base}{mine}/summary/").status_code, 404)
        self.assertEqual(outsider.get(f"{other_base}{mine}/").status_code, 404)
        self.assertEqual(outsider.get(f"{other_base}{mine}/summary/").status_code, 404)
        self.assertEqual(self.send(outsider, "patch", f"{other_base}{mine}/", {"name": "Hijack"}).status_code, 404)
        self.assertEqual(self.send(outsider, "delete", f"{other_base}{mine}/").status_code, 404)
        # A project of another organization cannot be put into my portfolio, on create or on edit.
        self.assertEqual(self.send(owner, "post", self.base, {"name": "Bad", "project_ids": [other_project.pk]})
                         .status_code, 404)
        self.assertEqual(self.send(owner, "patch", f"{self.base}{mine}/", {"project_ids": [other_project.pk]})
                         .status_code, 404)
        self.assertEqual(list(Portfolio.objects.values_list("name", flat=True)), ["Mine"])
        self.assertFalse(PortfolioProject.objects.exists())

    def test_summary_is_built_per_viewer_and_hides_projects_the_viewer_cannot_access(self):
        member_user, membership = self.member_with("portfolio-restricted@example.com", MembershipRole.MEMBER)
        owner = self.client_for(self.owner)
        created = self.send(owner, "post", self.base,
                            {"name": "Both", "project_ids": [self.open.pk, self.restricted.pk]})
        portfolio_id = created.json()["portfolio"]["portfolio_id"]
        for project, count in ((self.open, 2), (self.restricted, 3)):
            for index in range(count):
                TrackedKeyword.objects.create(project=project, keyword=f"term {index}", location_code=2840,
                                              language_code="en", device="desktop", created_by=self.owner)
        self.snapshot(self.open, 80, "good")
        self.snapshot(self.restricted, 60, "fair")
        summary = owner.get(f"{self.base}{portfolio_id}/summary/")
        self.assertIn("no-store", summary["Cache-Control"])
        data = summary.json()
        self.assertEqual([row["project_id"] for row in data["rows"]], sorted([self.open.pk, self.restricted.pk]))
        self.assertEqual(data["totals"], {"projects": 2, "tracked_keywords": 5, "scored_projects": 2,
                                          "average_site_health_score": 70.0})
        self.assertTrue(data["method"])
        # The member has no grant for the restricted project: it is absent from rows, counts and totals.
        member = self.client_for(member_user)
        data = member.get(f"{self.base}{portfolio_id}/summary/").json()
        self.assertEqual([row["project_id"] for row in data["rows"]], [self.open.pk])
        self.assertEqual(data["totals"], {"projects": 1, "tracked_keywords": 2, "scored_projects": 1,
                                          "average_site_health_score": 80.0})
        listed = member.get(self.base).json()["portfolios"][0]
        self.assertEqual((listed["project_ids"], listed["project_count"]), ([self.open.pk], 1))
        # Compare ids, not text: a substring check also matched digits inside the timestamp.
        detail = member.get(f"{self.base}{portfolio_id}/").json()["portfolio"]
        self.assertEqual((detail["project_ids"], detail["project_count"]), ([self.open.pk], 1))
        # A grant makes it visible to that viewer; revoking it removes it again, with no stale cache.
        grant = ProjectMembership.objects.create(project=self.restricted, organization_membership=membership)
        self.assertEqual(member.get(f"{self.base}{portfolio_id}/summary/").json()["totals"]["projects"], 2)
        grant.delete()
        self.assertEqual(member.get(f"{self.base}{portfolio_id}/summary/").json()["totals"]["projects"], 1)
        # A project that is not visible cannot be added by that member, and their edit keeps hidden members.
        self.assertEqual(self.send(member, "patch", f"{self.base}{portfolio_id}/",
                                   {"project_ids": [self.restricted.pk]}).status_code, 404)
        self.assertEqual(self.send(member, "patch", f"{self.base}{portfolio_id}/", {"project_ids": []}).status_code, 200)
        self.assertEqual(list(PortfolioProject.objects.values_list("project_id", flat=True)), [self.restricted.pk])
        self.assertEqual(owner.get(f"{self.base}{portfolio_id}/summary/").json()["totals"]["projects"], 1)

    def test_a_portfolio_without_scored_projects_has_no_average(self):
        owner = self.client_for(self.owner)
        portfolio_id = self.send(owner, "post", self.base, {"name": "Empty health", "project_ids": [self.open.pk]}
                                 ).json()["portfolio"]["portfolio_id"]
        data = owner.get(f"{self.base}{portfolio_id}/summary/").json()
        self.assertEqual(data["rows"][0]["site_health_score"], None)
        self.assertEqual(data["totals"], {"projects": 1, "tracked_keywords": 0, "scored_projects": 0,
                                          "average_site_health_score": None})

    def test_names_projects_and_limits_are_validated(self):
        owner = self.client_for(self.owner)
        first = self.send(owner, "post", self.base, {"name": "  Brand   sites ", "project_ids": [self.open.pk, self.open.pk]})
        self.assertEqual(first.json()["portfolio"]["name"], "Brand sites")
        self.assertEqual(first.json()["portfolio"]["project_ids"], [self.open.pk])
        self.assertEqual(self.send(owner, "post", self.base, {"name": "brand SITES"}).status_code, 409)
        for body in ({"name": "  "}, {"name": "x" * 61}, {"name": "bad\x00name"}, {"name": 3}, {},
                     {"name": "a", "extra": 1}, {"name": "a", "project_ids": "1"}, {"name": "a", "project_ids": ["1"]},
                     {"name": "a", "project_ids": [True]}, {"name": "a", "project_ids": [0]},
                     {"name": "a", "project_ids": list(range(1, 52))}):
            self.assertEqual(self.send(owner, "post", self.base, body).status_code, 400, body)
        portfolio_id = first.json()["portfolio"]["portfolio_id"]
        for body in ({}, {"project_ids": [None]}, {"other": 1}):
            self.assertEqual(self.send(owner, "patch", f"{self.base}{portfolio_id}/", body).status_code, 400, body)
        self.assertEqual(self.send(owner, "post", self.base, {"name": "Second"}).status_code, 201)
        self.assertEqual(self.send(owner, "patch", f"{self.base}{portfolio_id}/", {"name": "SECOND"}).status_code, 409)
        for index in range(18):
            self.assertEqual(self.send(owner, "post", self.base, {"name": f"P{index}"}).status_code, 201)
        self.assertEqual(self.send(owner, "post", self.base, {"name": "One too many"}).status_code, 400)
        self.assertEqual(owner.get(f"{self.base}999999/").status_code, 404)
        self.assertEqual(owner.get(f"{self.base}999999/summary/").status_code, 404)

    def test_deleting_a_project_or_the_organization_removes_portfolio_rows_only(self):
        other_owner = self.verified("portfolio-other-owner@example.com")
        other_org = create_organization(user=other_owner, name="Keeps its portfolios")
        other_project = create_project(organization=other_org, user=other_owner, name="Other keeps",
                                       canonical_origin="https://keeps-portfolio.example.com")
        mine = Portfolio.objects.create(organization=self.organization, name="Gone")
        theirs = Portfolio.objects.create(organization=other_org, name="Stays")
        PortfolioProject.objects.create(portfolio=mine, project=self.open)
        PortfolioProject.objects.create(portfolio=mine, project=self.restricted)
        PortfolioProject.objects.create(portfolio=theirs, project=other_project)
        self.restricted.delete()
        self.assertEqual(list(mine.portfolio_projects.values_list("project_id", flat=True)), [self.open.pk])
        scope = {model._meta.label: path for model, path in _customer_deletion_order()}
        self.assertEqual(scope["tenancy.Portfolio"], "organization_id")
        self.assertEqual(scope["tenancy.PortfolioProject"], "portfolio__organization_id")
        PortfolioProject.objects.filter(**{scope["tenancy.PortfolioProject"]: self.organization.pk}).delete()
        Portfolio.objects.filter(**{scope["tenancy.Portfolio"]: self.organization.pk}).delete()
        self.assertEqual(list(Portfolio.objects.values_list("name", flat=True)), ["Stays"])
        self.assertEqual(PortfolioProject.objects.count(), 1)
