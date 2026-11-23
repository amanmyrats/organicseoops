from datetime import timedelta
from hashlib import sha256
import json
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, RequestFactory, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import (AuditEvent, AuditEventType, MembershipRole, Organization, OrganizationMembership)
from tenancy.services import create_organization, create_project

from integrations.services import create_connection

from .models import (ActionReview, Finding, JobRun, JobStatus, Opportunity, ProjectReadToken, TrackedKeyword)
from .read_tokens import TOKEN, issue_token
from .site_health import create_segment
from .usage import UsageLimitError
from . import test_report_documents as document_fixtures


@override_settings(STORAGES=TEST_STORAGES,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ProjectReadApiTests(TransactionTestCase):
    # Helpers borrowed through the module, so the document tests themselves are not collected here.
    setUp_documents = document_fixtures.ReportDocumentTests.setUp  # also clears the shared rate-limit cache
    user = document_fixtures.ReportDocumentTests.user
    health_snapshot = document_fixtures.ReportDocumentTests.health_snapshot
    client_for = document_fixtures.ReportDocumentTests.client_for
    post = document_fixtures.ReportDocumentTests.post

    def setUp(self):
        self.setUp_documents()
        self.tokens = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/read-tokens/"

    def member(self, email, role):
        user = self.user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def body(self, **changes):
        return {"name": "Looker export", "expires_days": 30, "request_key": "read-token-0001", **changes}

    def issued(self, actor=None, key="read-token-0001"):
        row, token = issue_token(project=self.project, actor=actor or self.owner, name="Looker export",
                                 expires_days=30, request_key=key)
        return row, token

    def read(self, path, token, client=None, **extra):
        headers = {"HTTP_AUTHORIZATION": f"Bearer {token}"} if token is not None else {}
        return (client or Client()).get(path, **headers, **extra)

    def foreign(self):
        stranger = self.user("read-stranger@example.com")
        project = create_project(organization=create_organization(user=stranger, name="Read stranger org"),
            user=stranger, name="Read stranger project", canonical_origin="https://read-stranger.example.com")
        return stranger, project, self.health_snapshot(project, "https://read-stranger.example.com", stranger)

    def test_owner_issues_a_token_once_roles_and_tenancy_are_enforced_and_the_list_keeps_no_secret(self):
        self.assertEqual(Client().post(self.tokens, data=json.dumps(self.body()),
                                       content_type="application/json").status_code, 401)
        for role in (MembershipRole.VIEWER, MembershipRole.MEMBER):
            client = self.client_for(self.member(f"read-{role}@example.com", role))
            self.assertEqual(client.get(self.tokens).status_code, 403, role)
            self.assertEqual(self.post(client, self.body(), self.tokens).status_code, 403, role)
        stranger, _project, _snapshot = self.foreign()
        self.assertEqual(self.post(self.client_for(stranger), self.body(), self.tokens).status_code, 404)
        owner = self.client_for(self.owner)
        for bad in ({"expires_days": 91}, {"expires_days": 0}, {"expires_days": "30"}, {"name": "  "},
                    {"name": "x" * 81}, {"request_key": "short"}):
            self.assertEqual(self.post(owner, self.body(**bad), self.tokens).status_code, 409, bad)
        self.assertEqual(ProjectReadToken.objects.count(), 0)
        created = self.post(owner, self.body(name="  Looker export  "), self.tokens)
        self.assertEqual(created.status_code, 201, created.content)
        token = created.json()["token"]
        self.assertTrue(TOKEN.fullmatch(token))
        row = ProjectReadToken.objects.get()
        self.assertEqual((row.name, row.creator_id, row.token_digest), ("Looker export", self.owner.pk,
                                                                        sha256(token.encode()).hexdigest()))
        self.assertAlmostEqual((row.expires_at - row.created_at).total_seconds(), 30 * 86400, delta=5)
        self.assertNotIn(token, json.dumps([getattr(row, f.attname) for f in row._meta.concrete_fields], default=str))
        self.assertTrue(AuditEvent.objects.filter(event_type=AuditEventType.READ_TOKEN_CREATED, project=self.project,
                                                  details__read_token_id=row.pk).exists())
        # A replay never returns the token again; another admin reusing that key is refused.
        replay = self.post(owner, self.body(), self.tokens)
        self.assertEqual(replay.status_code, 200)
        self.assertNotIn("token", replay.json())
        admin = self.member("read-admin@example.com", MembershipRole.ADMIN)
        with self.assertRaises(ValidationError):
            issue_token(project=self.project, actor=admin, name="Looker export", expires_days=30,
                        request_key="read-token-0001")
        listing = self.client_for(admin).get(self.tokens)
        self.assertEqual(listing.status_code, 200)
        self.assertEqual([(item["state"], item["creator"]) for item in listing.json()["tokens"]],
                         [("active", "another_member")])
        for secret in (token, row.token_digest, "read-token-0001"):
            self.assertNotIn(secret, listing.content.decode())
        with patch("jobs.read_tokens.MAX_ACTIVE", 1):
            self.assertEqual(self.post(owner, self.body(request_key="read-token-0002"), self.tokens).status_code, 409)
        self.assertEqual(ProjectReadToken.objects.count(), 1)

    def test_bearer_reads_only_the_token_project_and_never_uses_the_session(self):
        _row, token = self.issued()
        stranger, foreign_project, foreign_snapshot = self.foreign()
        foreign_segment = create_segment(project=foreign_project, actor=stranger, name="Blog", path_prefix="/blog")
        crawl = self.snapshot.crawl_run_id
        summary = self.read("/api/read/v1/project/", token)
        self.assertEqual(summary.status_code, 200, summary.content)
        self.assertEqual((summary.json()["project_id"], summary.json()["canonical_origin"]),
                         (self.project.pk, "https://documents.example.com"))
        self.assertFalse(summary.cookies)
        self.assertEqual(summary["Referrer-Policy"], "no-referrer")
        listing = self.read("/api/read/v1/site-health/", token)
        self.assertEqual(listing.status_code, 200, listing.content)
        self.assertEqual([item["crawl_run_id"] for item in listing.json()["snapshots"]], [crawl])
        self.assertFalse(listing.cookies)
        detail = self.read(f"/api/read/v1/site-health/{crawl}/", token)
        self.assertEqual((detail.status_code, detail.json()["project_id"]), (200, self.project.pk))
        self.assertIsNotNone(ProjectReadToken.objects.get().last_used_at)
        # Another project's crawl, segment or compare side is not found through this token.
        self.assertEqual(self.read(f"/api/read/v1/site-health/{foreign_snapshot.crawl_run_id}/", token).status_code, 404)
        self.assertEqual(self.read(f"/api/read/v1/site-health/?segment={foreign_segment.pk}", token).status_code, 404)
        self.assertEqual(self.read(f"/api/read/v1/site-health/compare/?base={foreign_snapshot.crawl_run_id}"
                                   f"&target={crawl}", token).status_code, 404)
        # Unknown query keys are refused; a token in the query is never read.
        self.assertEqual(self.read("/api/read/v1/project/?project_id=1", token).status_code, 400)
        self.assertEqual(self.read(f"/api/read/v1/project/?token={token}", None).status_code, 401)
        # A logged-in browser without a bearer, or with a bad one, gets the same 401 as anyone else.
        session = self.client_for(self.owner)
        for presented in (None, token[:-1], "osr1_" + "A" * 43):
            denied = self.read("/api/read/v1/site-health/", presented, client=session)
            self.assertEqual((denied.status_code, denied.json()), (401, {"errors": [{"code": "token_unavailable"}]}))
            self.assertIn("Bearer", denied["WWW-Authenticate"])
        self.assertEqual(Client().post("/api/read/v1/site-health/", HTTP_AUTHORIZATION=f"Bearer {token}").status_code, 405)

    def stored_rows(self, project, actor):
        """C26.1b fixtures: a tracked keyword, an action, a Search Console source (the crawl comes from the snapshot)."""
        keyword = TrackedKeyword.objects.create(project=project, keyword="seo audit", location_code=2840,
                                                language_code="en", device="desktop", created_by=actor)
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor,
            handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        JobRun.objects.filter(pk=job.pk).update(status=JobStatus.SUCCEEDED)
        finding, = Finding.objects.bulk_create([Finding(project=project, actor=actor, source_backlink=job,
            detector="technical_missing_title", method_version="v1", subject=project.canonical_origin + "/a",
            fingerprint="c" * 64, evidence={})])
        review = Opportunity.objects.create(project=project, finding=finding, actor=actor, priority="high",
                                            review_reason="Money page")
        action = ActionReview.objects.create(project=project, opportunity=review, actor=actor,
            request_key=f"read-action-{project.pk:04d}", state="accepted", action_kind="refresh",
            affected_urls=[project.canonical_origin + "/a"], acceptance_criteria="Unique title", reason="Missing title")
        connection = create_connection(project=project, user=actor, provider="google_search_console",
            external_property_id=project.canonical_origin + "/", capabilities=["csv_import", "query_metrics"],
            available_dimensions=["date", "query"], source_semantics="search_console_performance",
            source_semantics_version="gsc-performance-v1")
        return keyword, action, connection

    def test_rank_actions_crawl_statistics_and_search_performance_are_read_for_the_token_project_only(self):
        _row, token = self.issued()
        keyword, action, connection = self.stored_rows(self.project, self.owner)
        stranger, foreign_project, foreign_snapshot = self.foreign()
        foreign_keyword, foreign_action, foreign_connection = self.stored_rows(foreign_project, stranger)

        def ok(path):
            response = self.read(path, token)
            self.assertEqual(response.status_code, 200, (path, response.content))
            self.assertEqual(response.json()["project_id"], self.project.pk, path)
            self.assertEqual((response["Cache-Control"], response["Referrer-Policy"]),
                             ("private, no-store", "no-referrer"), path)
            self.assertFalse(response.cookies, path)
            return response.json()

        summary = ok("/api/read/v1/project/")
        self.assertEqual(summary["search_console_sources"], [{"connection_id": connection.pk,
            "property": connection.external_property_id, "state": "active"}])
        self.assertIn("/api/read/v1/search-performance/<connection_id>/", summary["resources"])
        # Rank tracking: overview, metrics and one keyword's history; another project's keyword is never listed or read.
        overview = ok("/api/read/v1/rank-tracking/")
        self.assertEqual([item["keyword_id"] for item in overview["keywords"]], [keyword.pk])
        metrics = ok("/api/read/v1/rank-tracking/metrics/?device=desktop")
        self.assertEqual([item["keyword_id"] for item in metrics["keywords"]], [keyword.pk])
        ok(f"/api/read/v1/rank-tracking/history/?keyword_id={keyword.pk}")
        self.assertEqual(self.read(f"/api/read/v1/rank-tracking/history/?keyword_id={foreign_keyword.pk}",
                                   token).status_code, 404)
        # Actions list: only this project's action.
        actions = ok("/api/read/v1/actions/")
        self.assertEqual([item["action_id"] for item in actions["actions"]], [str(action.action_id)])
        self.assertNotIn(str(foreign_action.action_id), json.dumps(actions))
        # Crawl statistics: the latest crawl by default, a named crawl, and never another project's crawl.
        self.assertEqual(ok("/api/read/v1/crawl-statistics/")["crawl"]["crawl_run_id"], self.snapshot.crawl_run_id)
        ok(f"/api/read/v1/crawl-statistics/?crawl={self.snapshot.crawl_run_id}")
        self.assertEqual(self.read(f"/api/read/v1/crawl-statistics/?crawl={foreign_snapshot.crawl_run_id}",
                                   token).status_code, 404)
        # Search performance: this project's source only.
        self.assertEqual(ok(f"/api/read/v1/search-performance/{connection.pk}/?days=28")["connection_id"],
                         connection.pk)
        self.assertEqual(self.read(f"/api/read/v1/search-performance/{foreign_connection.pk}/", token).status_code,
                         404)
        # Unknown query keys are refused on the new resources, and a write method never reaches the reused views.
        for path in ("/api/read/v1/rank-tracking/?project_id=1", "/api/read/v1/actions/?limit=5",
                     f"/api/read/v1/search-performance/{connection.pk}/?connection_id=1"):
            self.assertEqual(self.read(path, token).status_code, 400, path)
        for path in ("/api/read/v1/rank-tracking/", "/api/read/v1/actions/"):
            self.assertEqual(Client().post(path, data="{}", content_type="application/json",
                                           HTTP_AUTHORIZATION=f"Bearer {token}").status_code, 405, path)
        self.assertEqual(ActionReview.objects.filter(project=self.project).count(), 1)

    def test_one_indistinguishable_401_for_revoked_expired_demoted_inactive_lapsed_and_closed(self):
        admin = self.member("read-admin@example.com", MembershipRole.ADMIN)
        row, token = self.issued(actor=admin)
        path = "/api/read/v1/project/"
        self.assertEqual(self.read(path, token).status_code, 200)

        def denied():
            response = self.read(path, token)
            self.assertEqual((response.status_code, response.json()), (401, {"errors": [{"code": "token_unavailable"}]}))
        # A creator demoted below the issuing role stops the token even though they can still view the project.
        OrganizationMembership.objects.filter(user=admin).update(role=MembershipRole.MEMBER)
        denied()
        OrganizationMembership.objects.filter(user=admin).update(role=MembershipRole.ADMIN)
        get_user_model().objects.filter(pk=admin.pk).update(is_active=False)
        denied()
        get_user_model().objects.filter(pk=admin.pk).update(is_active=True)
        with patch("jobs.read_tokens.require_billable_access", side_effect=UsageLimitError("x", category="trial_unavailable")):
            denied()
        ProjectReadToken.objects.filter(pk=row.pk).update(created_at=timezone.now() - timedelta(days=2),
                                                          expires_at=timezone.now() - timedelta(days=1))
        denied()
        ProjectReadToken.objects.filter(pk=row.pk).update(expires_at=timezone.now() + timedelta(days=1))
        self.assertEqual(self.read(path, token).status_code, 200)
        # Revocation: owner/admin only, idempotent, one-way, audited.
        revoke = f"{self.tokens}{row.pk}/revoke/"
        viewer = self.client_for(self.member("read-viewer@example.com", MembershipRole.VIEWER))
        self.assertEqual(self.post(viewer, {}, revoke).status_code, 403)
        owner = self.client_for(self.owner)
        self.assertEqual(self.post(owner, {}, f"{self.tokens}{row.pk + 999}/revoke/").status_code, 404)
        revoked = self.post(owner, {}, revoke)
        self.assertEqual((revoked.status_code, revoked.json()["token_row"]["state"]), (200, "revoked"))
        self.assertEqual(self.post(owner, {}, revoke).status_code, 200)
        self.assertEqual(AuditEvent.objects.filter(event_type=AuditEventType.READ_TOKEN_REVOKED).count(), 1)
        denied()
        row.refresh_from_db()
        self.assertEqual(row.revoked_by_id, self.owner.pk)
        row.revoked_at = None
        with self.assertRaises(ValidationError):
            row.save()
        # Organization closure revokes every remaining token.
        live, live_token = self.issued(key="read-token-0002")
        from tenancy.closure import close_organization_locally
        closure = RequestFactory().post("/api/organizations/close/")
        closure.user = self.owner
        with patch("tenancy.services.did_recently_authenticate", return_value=True):
            close_organization_locally(organization=self.organization, actor=self.owner, request=closure)
        self.assertIsNotNone(ProjectReadToken.objects.get(pk=live.pk).revoked_at)
        self.assertEqual(self.read(path, live_token).status_code, 401)

    def mcp(self, token, message, client=None, **headers):
        """POST one MCP message the way a Streamable HTTP client does (CSRF checks on, as for a browser session)."""
        extra = {"HTTP_ACCEPT": "application/json, text/event-stream", **headers}
        if token is not None:
            extra["HTTP_AUTHORIZATION"] = f"Bearer {token}"
        data = message if isinstance(message, str) else json.dumps(message)
        return (client or Client(enforce_csrf_checks=True)).post(
            "/api/read/v1/mcp/", data=data, content_type=extra.pop("content_type", "application/json"), **extra)

    def rpc(self, token, method, params=None, message_id=1):
        message = {"jsonrpc": "2.0", "id": message_id, "method": method}
        if params is not None:
            message["params"] = params
        response = self.mcp(token, message)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual((response.json()["jsonrpc"], response.json()["id"]), ("2.0", message_id))
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertNotIn("Mcp-Session-Id", response)
        self.assertFalse(response.cookies)
        return response.json()

    def test_mcp_transport_initialize_and_tools_list_match_the_resource_table(self):
        from .read_mcp import LATEST_PROTOCOL_VERSION, TOOLS, path_arguments
        from .read_api import RESOURCES
        _row, token = self.issued()
        initialize = {"protocolVersion": "2025-06-18", "capabilities": {},
                      "clientInfo": {"name": "test-client", "version": "1"}}
        # No bearer, a bad one, or only a logged-in session: one 401 with a Bearer challenge.
        session = self.client_for(self.owner)
        for presented, client in ((None, None), (token[:-1], None), (None, session)):
            denied = self.mcp(presented, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": initialize},
                              client=client)
            self.assertEqual((denied.status_code, denied.json()), (401, {"errors": [{"code": "token_unavailable"}]}))
            self.assertIn("Bearer", denied["WWW-Authenticate"])
        # Stateless JSON mode: no SSE stream on GET and no session to DELETE.
        for method in ("get", "delete"):
            response = getattr(Client(), method)("/api/read/v1/mcp/", HTTP_AUTHORIZATION=f"Bearer {token}")
            self.assertEqual((response.status_code, response["Allow"]), (405, "POST"), method)
        # Version negotiation: a supported version is echoed, an unknown one gets the latest.
        result = self.rpc(token, "initialize", initialize)["result"]
        self.assertEqual((result["protocolVersion"], result["capabilities"], result["serverInfo"]["name"]),
                         ("2025-06-18", {"tools": {"listChanged": False}}, "organicseoops-read"))
        self.assertEqual(self.rpc(token, "initialize", {**initialize, "protocolVersion": "1999-01-01"})["result"][
            "protocolVersion"], LATEST_PROTOCOL_VERSION)
        self.assertEqual(self.rpc(token, "ping")["result"], {})
        # Notifications get 202 with no body.
        accepted = self.mcp(token, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertEqual((accepted.status_code, accepted.content), (202, b""))
        # Transport and JSON-RPC refusals.
        message = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
        self.assertEqual(self.mcp(token, message, HTTP_ACCEPT="application/json").status_code, 406)
        self.assertEqual(self.mcp(token, message, content_type="text/plain").status_code, 415)
        self.assertEqual(self.mcp(token, "{not json").json()["error"]["code"], -32700)
        self.assertEqual(self.mcp(token, [message]).json()["error"]["code"], -32600)
        self.assertEqual(self.mcp(token, {**message, "id": True}).status_code, 400)
        self.assertEqual(self.mcp(token, message, HTTP_MCP_PROTOCOL_VERSION="1999-01-01").status_code, 400)
        self.assertEqual(self.mcp(token, message, HTTP_MCP_PROTOCOL_VERSION="2025-11-25").status_code, 200)
        self.assertEqual(self.rpc(token, "resources/list")["error"]["code"], -32601)
        # tools/list maps 1:1 to the read API resource table, with exactly its allowed keys and path ids.
        tools = self.rpc(token, "tools/list")["result"]["tools"]
        self.assertEqual(sorted(TOOLS.values()), sorted(RESOURCES))
        self.assertEqual(len(tools), len(RESOURCES))
        for tool in tools:
            resource = TOOLS[tool["name"]]
            self.assertEqual(set(tool["inputSchema"]["properties"]),
                             set(RESOURCES[resource][1]) | set(path_arguments(resource)), resource)
            self.assertTrue(set(path_arguments(resource)) <= set(tool["inputSchema"].get("required", [])), resource)
            self.assertEqual((tool["inputSchema"]["type"], tool["annotations"]["readOnlyHint"]), ("object", True))

    def test_mcp_tool_calls_read_the_token_project_only_and_never_write(self):
        from django.core.exceptions import PermissionDenied
        from .models import SiteHealthSnapshot
        from .read_api import serve_resource
        row, token = self.issued()
        keyword, _action, connection = self.stored_rows(self.project, self.owner)
        stranger, foreign_project, foreign_snapshot = self.foreign()
        foreign_keyword, _foreign_action, foreign_connection = self.stored_rows(foreign_project, stranger)
        before = (SiteHealthSnapshot.objects.count(), JobRun.objects.count(), ActionReview.objects.count())

        def call(name, arguments=None):
            params = {"name": name} if arguments is None else {"name": name, "arguments": arguments}
            return self.rpc(token, "tools/call", params)

        def ok(name, arguments=None):
            result = call(name, arguments)["result"]
            self.assertNotIn("isError", result, (name, result))
            data = json.loads(result["content"][0]["text"])
            self.assertEqual((result["content"][0]["type"], data["project_id"]), ("text", self.project.pk), name)
            return data

        def failed(name, arguments=None):
            result = call(name, arguments)["result"]
            self.assertIs(result["isError"], True, (name, arguments))
            return result["content"][0]["text"]

        summary = ok("project")
        self.assertEqual(summary["search_console_sources"][0]["connection_id"], connection.pk)
        crawl = self.snapshot.crawl_run_id
        self.assertEqual([item["crawl_run_id"] for item in ok("site_health")["snapshots"]], [crawl])
        ok("site_health_detail", {"crawl_run_id": crawl})
        self.assertEqual([item["keyword_id"] for item in ok("rank_tracking")["keywords"]], [keyword.pk])
        ok("rank_tracking_metrics", {"device": "desktop"})
        ok("rank_tracking_history", {"keyword_id": keyword.pk})
        ok("actions")
        ok("crawl_statistics", {"crawl": crawl})
        ok("search_performance", {"connection_id": connection.pk, "days": 28})
        # Another project's ids are not found through this token.
        self.assertIn("HTTP 404", failed("site_health_detail", {"crawl_run_id": foreign_snapshot.crawl_run_id}))
        self.assertIn("HTTP 404", failed("rank_tracking_history", {"keyword_id": foreign_keyword.pk}))
        self.assertIn("HTTP 404", failed("search_performance", {"connection_id": foreign_connection.pk}))
        self.assertIn("HTTP 404", failed("crawl_statistics", {"crawl": foreign_snapshot.crawl_run_id}))
        self.assertIn("HTTP 404", failed("site_health_compare", {"base": foreign_snapshot.crawl_run_id,
                                                                 "target": crawl}))
        # Arguments must match the input schema exactly; an unknown tool is a protocol error.
        for name, arguments in (("project", {"project_id": self.project.pk}), ("site_health_detail", {}),
                                ("site_health_detail", {"crawl_run_id": str(crawl)}),
                                ("rank_tracking_metrics", {"device": "tablet"}),
                                ("search_performance", {"connection_id": connection.pk, "days": 30}),
                                ("actions", ["x"])):
            failed(name, arguments)
        self.assertEqual(call("delete_project")["error"]["code"], -32602)
        # Nothing was built, queued or changed by any call; the shared reader refuses a non-GET request.
        self.assertEqual((SiteHealthSnapshot.objects.count(), JobRun.objects.count(), ActionReview.objects.count()),
                         before)
        with self.assertRaises(PermissionDenied):
            serve_resource(RequestFactory().post("/api/read/v1/mcp/"), row, "site-health")
        # A demoted creator stops the token for MCP too.
        OrganizationMembership.objects.filter(user=self.owner).update(role=MembershipRole.MEMBER)
        self.assertEqual(self.mcp(token, {"jsonrpc": "2.0", "id": 9, "method": "tools/list"}).status_code, 401)

    def test_tokens_are_exported_without_secret_fields_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        mine, _token = self.issued()
        stranger, foreign_project, _snapshot = self.foreign()
        theirs, _ = issue_token(project=foreign_project, actor=stranger, name="Theirs", expires_days=7,
                                request_key="read-token-0001")
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
            model_label="jobs.ProjectReadToken", after_id=0, through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertNotIn("token_digest", row)
        self.assertNotIn("request_key", row)
        self.assertEqual(row["name"], "Looker export")
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(ProjectReadToken.objects.filter(pk=mine.pk).exists())
        self.assertTrue(ProjectReadToken.objects.filter(pk=theirs.pk).exists())
