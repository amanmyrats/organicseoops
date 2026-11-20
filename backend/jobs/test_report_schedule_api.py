import json
from unittest.mock import patch

from django.test import Client, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole, Project
from tenancy.services import create_organization, create_project

from . import test_report_delivery as delivery_fixtures  # module imports, so their test classes do not run twice
from . import test_report_documents as document_fixtures
from .models import ProjectReportEmailDelivery, ProjectReportPendingDelivery, ProjectReportSchedule
from .report_schedule import create_schedule, scan_report_schedules
from .test_report_delivery import ENABLED
from .usage import UsageLimitError


@override_settings(STORAGES=TEST_STORAGES, **ENABLED,
                   CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class ReportScheduleApiTests(TransactionTestCase):
    # Budgets shared by every client of a test: `report_schedule_write` 30/h/user, 60/h/ip;
    # approve uses `report_share_create` 10/h/user, 20/h/ip; preview `report_email_preview` 30/h/user.
    setUp = delivery_fixtures.ReportEmailDeliveryTests.setUp  # real site_health document, dispatch patched
    setUp_documents = delivery_fixtures.ReportEmailDeliveryTests.setUp_documents  # also clears the rate-limit cache
    user = delivery_fixtures.ReportEmailDeliveryTests.user
    health_snapshot = delivery_fixtures.ReportEmailDeliveryTests.health_snapshot
    member = delivery_fixtures.ReportEmailDeliveryTests.member
    client_for = document_fixtures.ReportDocumentTests.client_for

    def api(self, project=None):
        project = project or self.project
        return f"/api/organizations/{project.organization_id}/projects/{project.pk}/"

    def post(self, client, path, body):
        cookie = client.cookies.get("csrftoken")
        return client.post(path, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=cookie.value if cookie else "")

    def body(self, **changes):
        return {"request_key": "schedule-api-0001", "template": "site_health_overview",
                "widget_kinds": ["site_health"], "title": "Weekly health", "language": "en",
                "recipients": ["Reader@Example.invalid", "boss@example.invalid"], "cadence": "weekly",
                "acknowledge_external_delivery": True, **changes}

    def enabled(self, client, schedule_id, value, project=None):
        return self.post(client, f"{self.api(project)}report-schedules/{schedule_id}/enabled/", {"enabled": value})

    def pending_path(self, pending_id, decision, project=None):
        return f"{self.api(project)}report-schedules/pending/{pending_id}/{decision}/"

    def foreign(self):
        stranger = self.user("schedule-api-stranger@example.com")
        project = create_project(organization=create_organization(user=stranger, name="Schedule API stranger"),
            user=stranger, name="Schedule API stranger project", canonical_origin="https://schedule-api.example.com")
        schedule = create_schedule(project=project, actor=stranger, request_key="schedule-api-theirs",
            template="site_health_overview", widget_kinds=["site_health"], title="Theirs", language="tr",
            recipients=["okur@example.invalid"], cadence="monthly", acknowledge_external_delivery=True)
        return stranger, project, schedule

    def sibling(self):
        """A second project of the same organization (past the trial's project cap, like other fixtures): its URL
        never reaches this project's rows."""
        return Project.objects.create(organization=self.organization, name="Schedule API sibling",
                                      canonical_origin="https://schedule-sibling.example.com")

    def test_members_read_owners_and_admins_create_pause_and_resume_and_tenants_stay_apart(self):
        stranger_user, _foreign_project, theirs = self.foreign()
        stranger = self.client_for(stranger_user)
        viewer = self.client_for(self.member("schedule-api-viewer@example.com", MembershipRole.VIEWER))
        member = self.client_for(self.member("schedule-api-member@example.com", MembershipRole.MEMBER))
        admin = self.client_for(self.member("schedule-api-admin@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        schedules = self.api() + "report-schedules/"
        write_paths = (schedules, f"{schedules}{theirs.pk}/enabled/", self.pending_path(1, "approve"),
                       self.pending_path(1, "dismiss"))
        # Anonymous 401 and non-member 404 on every route; viewers and members read but never write.
        self.assertEqual(Client().get(schedules).status_code, 401)
        self.assertEqual(stranger.get(schedules).status_code, 404)
        for path in write_paths:
            self.assertEqual(Client().post(path, data="{}", content_type="application/json").status_code, 401)
            self.assertEqual(self.post(stranger, path, {}).status_code, 404)
            for client in (viewer, member):
                self.assertEqual(self.post(client, path, self.body()).status_code, 403, path)
        listed = viewer.get(schedules).json()
        self.assertEqual((listed["schedules"], listed["pending"], listed["runs"], listed["can_manage"],
                          listed["enabled"], listed["limits"]["max_enabled"]), ([], [], [], False, True, 5))
        self.assertFalse(ProjectReportSchedule.objects.filter(project=self.project).exists())
        # Wrong-typed or incomplete bodies are refused as 409, never a 500, and nothing is created.
        for number, bad in enumerate(({"template": ["site_health_overview"]}, {"widget_kinds": [{"kind": 1}]},
                                      {"widget_kinds": "site_health"}, {"title": "Weekly\u0000health"},
                                      {"title": 5}, {"recipients": [["reader@example.invalid"]]},
                                      {"recipients": "reader@example.invalid"}, {"cadence": "daily"},
                                      {"language": ["en"]}, {"acknowledge_external_delivery": 1},
                                      {"request_key": 5}, {"request_key": "bad\u0000key-123"}, {"extra": 1})):
            client = owner if number % 2 else admin  # each user stays inside its write budget
            response = self.post(client, schedules, {**self.body(request_key=f"schedule-api-bad{number:02d}"), **bad})
            self.assertEqual(response.status_code, 409, bad)
        missing = self.body()
        del missing["cadence"]
        self.assertEqual(self.post(owner, schedules, missing).status_code, 409)
        self.assertFalse(ProjectReportSchedule.objects.filter(project=self.project).exists())
        # Billing loss reads like a foreign project (404) and creates nothing.
        with patch("jobs.report_delivery.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.post(owner, schedules, self.body()).status_code, 404)
        # The owner creates (201); the same key replays (200); the key of another schedule is 409.
        created = self.post(owner, schedules, self.body())
        self.assertEqual(created.status_code, 201, created.content)
        schedule = created.json()["schedule"]
        self.assertEqual((schedule["recipients"], schedule["recipient_count"], schedule["enabled"],
                          schedule["created_by"]), (["reader@example.invalid", "boss@example.invalid"], 2, True, "you"))
        self.assertNotIn("request_key", schedule)
        replay = self.post(owner, schedules, self.body())
        self.assertEqual((replay.status_code, replay.json()["schedule"]["id"]), (200, schedule["id"]))
        self.assertEqual(self.post(owner, schedules, self.body(title="Another")).status_code, 409)
        # Viewers see the schedule with a recipient count only, never the addresses or the private request key.
        seen = viewer.get(schedules)
        row = seen.json()["schedules"][0]
        self.assertEqual((row["id"], row["recipients"], row["recipient_count"], row["created_by"]),
                         (schedule["id"], None, 2, "another_member"))
        for private in ("@example.invalid", "schedule-api-0001", "request_key"):
            self.assertNotIn(private, seen.content.decode())
        self.assertEqual([item["id"] for item in seen.json()["schedules"]], [schedule["id"]])  # theirs is not listed
        self.assertEqual(owner.get(schedules).json()["schedules"][0]["recipients"],
                         ["reader@example.invalid", "boss@example.invalid"])
        # Pause, a repeated pause, resume; a wrong type is 409.
        paused = self.enabled(admin, schedule["id"], False)
        self.assertEqual((paused.status_code, paused.json()["schedule"]["enabled"],
                          paused.json()["schedule"]["last_error_category"]), (200, False, "paused"))
        self.assertEqual(self.enabled(admin, schedule["id"], False).status_code, 200)
        self.assertEqual(self.enabled(owner, schedule["id"], "yes").status_code, 409)
        resumed = self.enabled(owner, schedule["id"], True)
        self.assertEqual((resumed.status_code, resumed.json()["schedule"]["enabled"]), (200, True))
        # Another organization's schedule, or this one under a sibling project's URL, is 404 and unchanged.
        self.assertEqual(self.enabled(owner, theirs.pk, False).status_code, 404)
        self.assertTrue(ProjectReportSchedule.objects.get(pk=theirs.pk).enabled)
        sibling = self.sibling()
        self.assertEqual(self.enabled(owner, schedule["id"], False, project=sibling).status_code, 404)
        self.assertTrue(ProjectReportSchedule.objects.get(pk=schedule["id"]).enabled)
        self.assertEqual(owner.get(self.api(sibling) + "report-schedules/").json()["schedules"], [])
        with patch("jobs.report_delivery.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.enabled(owner, schedule["id"], False).status_code, 404)
        # A newer paused schedule lists after the enabled one (schedules cannot be deleted, so live ones come first).
        newer = self.post(admin, schedules, self.body(request_key="schedule-api-0003", title="Paused health"))
        self.assertEqual(newer.status_code, 201)
        self.assertEqual(self.enabled(admin, newer.json()["schedule"]["id"], False).status_code, 200)
        self.assertEqual([(row["id"], row["enabled"]) for row in viewer.get(schedules).json()["schedules"]],
                         [(schedule["id"], True), (newer.json()["schedule"]["id"], False)])
        # The write budget answers 429 before anything changes.
        with patch("jobs.report_delivery_api.ratelimit.consume", return_value=False) as consume:
            self.assertEqual(self.post(owner, schedules, self.body(request_key="schedule-api-0002")).status_code, 429)
            self.assertEqual(self.enabled(owner, schedule["id"], False).status_code, 429)
        self.assertEqual([call.kwargs["action"] for call in consume.call_args_list], ["report_schedule_write"] * 2)
        self.assertEqual(ProjectReportSchedule.objects.filter(project=self.project).count(), 2)
        self.assertTrue(ProjectReportSchedule.objects.get(pk=schedule["id"]).enabled)

    def test_pending_deliveries_are_approved_after_a_preview_or_dismissed_by_owners_and_admins_only(self):
        stranger_user, _foreign_project, _theirs = self.foreign()
        stranger = self.client_for(stranger_user)
        viewer = self.client_for(self.member("schedule-api-viewer2@example.com", MembershipRole.VIEWER))
        admin = self.client_for(self.member("schedule-api-admin2@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        schedules = self.api() + "report-schedules/"
        self.assertEqual(self.post(owner, schedules, self.body()).status_code, 201)
        scanned = scan_report_schedules()  # the stranger's project has no site health source: skipped
        self.assertEqual((scanned["created"], scanned["skipped"]), (1, 1))
        pending = list(ProjectReportPendingDelivery.objects.filter(project=self.project).order_by("pk"))
        self.assertEqual([row.state for row in pending], ["pending", "pending"])
        # Every member sees the occurrence with its chosen source and the pending rows without addresses.
        seen = viewer.get(schedules)
        listed = seen.json()
        run = listed["runs"][0]
        self.assertEqual((run["state"], run["document_id"], run["sources"][0]["kind"],
                          run["sources"][0]["source"]["site_health_snapshot_id"]),
                         ("created", pending[0].document_id, "site_health",
                          pending[0].document.widgets[0]["source"]["site_health_snapshot_id"]))
        self.assertEqual([(row["id"], row["recipient"], row["state"], row["can_approve"]) for row in listed["pending"]],
                         [(pending[1].pk, None, "pending", False), (pending[0].pk, None, "pending", False)])
        self.assertNotIn("@example.invalid", seen.content.decode())
        self.assertEqual(len(listed["runs"]), 1)  # the stranger's occurrence is not listed
        owner_rows = owner.get(schedules).json()["pending"]
        self.assertEqual([(row["recipient"], row["can_approve"]) for row in owner_rows],
                         [("boss@example.invalid", True), ("reader@example.invalid", True)])
        # Viewers get 403, the stranger and a sibling project's URL 404; nothing changes.
        approve, dismiss = self.pending_path(pending[0].pk, "approve"), self.pending_path(pending[0].pk, "dismiss")
        for path in (approve, dismiss):
            self.assertEqual(self.post(viewer, path, {}).status_code, 403)
            self.assertEqual(self.post(stranger, path, {}).status_code, 404)
        sibling = self.sibling()
        self.assertEqual(self.post(owner, self.pending_path(pending[0].pk, "dismiss", sibling), {}).status_code, 404)
        # The owner previews the exact message through the delivery preview with the row's document and address.
        shown = self.post(owner, self.api() + "report-deliveries/preview/",
                          {"document_id": pending[0].document_id, "recipient": pending[0].recipient,
                           "language": pending[0].language})
        self.assertEqual(shown.status_code, 200)
        approval = {"message_sha256": shown.json()["message_sha256"], "acknowledge_external_delivery": True}
        self.assertEqual(self.post(owner, self.pending_path(pending[0].pk, "approve", sibling), approval).status_code,
                         404)
        for bad in ({"message_sha256": "0" * 64}, {"acknowledge_external_delivery": False}, {"extra": 1},
                    {"message_sha256": 5}):
            self.assertEqual(self.post(admin, approve, {**approval, **bad}).status_code, 409, bad)
        with override_settings(REPORT_EMAIL_DELIVERY_ENABLED=False):  # off until configured: approve is 409
            disabled = self.post(owner, approve, approval)
            self.assertEqual((disabled.status_code, disabled.json()["errors"][0]["message"]),
                             (409, "Report email delivery is not enabled on this platform."))
            self.assertFalse(viewer.get(schedules).json()["enabled"])
        with patch("jobs.report_delivery.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.post(owner, approve, approval).status_code, 404)
        self.assertEqual([ProjectReportPendingDelivery.objects.get(pk=row.pk).state for row in pending],
                         ["pending", "pending"])
        self.assertFalse(ProjectReportEmailDelivery.objects.exists())
        self.dispatch.assert_not_called()
        # The admin dismisses the newer row (a repeat replays; a body is refused); undecided rows still list first.
        other = self.pending_path(pending[1].pk, "dismiss")
        self.assertEqual(self.post(admin, other, {"reason": "x"}).status_code, 409)
        dismissed = self.post(admin, other, {})
        self.assertEqual((dismissed.status_code, dismissed.json()["pending"]["state"],
                          dismissed.json()["pending"]["decided_by"]), (200, "dismissed", "you"))
        self.assertEqual(self.post(admin, other, {}).status_code, 200)
        self.assertEqual([(row["id"], row["state"]) for row in owner.get(schedules).json()["pending"]],
                         [(pending[0].pk, "pending"), (pending[1].pk, "dismissed")])
        # The owner approves the previewed message; a double click replays; the response never carries the body.
        accepted = self.post(owner, approve, approval)
        self.assertEqual(accepted.status_code, 202, accepted.content)
        delivery = accepted.json()["delivery"]
        self.assertEqual((delivery["state"], delivery["recipient"], delivery["document_id"], delivery["approved_by"]),
                         ("queued", "reader@example.invalid", pending[0].document_id, "you"))
        self.assertEqual((accepted.json()["pending"]["state"], accepted.json()["pending"]["delivery_id"]),
                         ("approved", delivery["id"]))
        self.assertNotIn("body", delivery)
        self.assertNotIn("Figures:", accepted.content.decode())
        self.assertEqual(self.post(owner, approve, approval).json()["delivery"]["id"], delivery["id"])
        self.dispatch.assert_called_once_with(delivery["id"])
        self.assertEqual(self.post(admin, dismiss, {}).status_code, 409)  # already decided
        rows = {row["id"]: row for row in viewer.get(schedules).json()["pending"]}
        self.assertEqual((rows[pending[0].pk]["state"], rows[pending[0].pk]["delivery_id"],
                          rows[pending[0].pk]["decided_by"], rows[pending[1].pk]["state"]),
                         ("approved", delivery["id"], "another_member", "dismissed"))
        # Both writes answer 429 once their budget is used up; approve spends the report email send budget.
        with patch("jobs.report_delivery_api.ratelimit.consume", return_value=False) as consume:
            self.assertEqual(self.post(owner, approve, approval).status_code, 429)
            self.assertEqual(self.post(owner, other, {}).status_code, 429)
        self.assertEqual([call.kwargs["action"] for call in consume.call_args_list],
                         ["report_share_create", "report_schedule_write"])
        self.assertEqual(ProjectReportEmailDelivery.objects.count(), 1)
