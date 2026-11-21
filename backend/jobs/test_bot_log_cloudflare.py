from datetime import timedelta
from hashlib import sha256
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import Client, SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import OrganizationMembership, ProjectOriginVerification
from tenancy.services import create_organization, create_project
from .bot_log_cloudflare import convert
from .bot_log_import import HANDLER, execute_bot_log_import
from .bot_logs import BotLogError, validate_summary
from .indexation import build_indexation_evidence
from .models import CrawlPageSnapshot, CrawlRun, JobRun

ORIGIN = "https://log.example.invalid"


def line(**changes):
    row = {"EdgeStartTimestamp": "2026-11-20T10:00:00Z", "ClientRequestHost": "log.example.invalid",
           "ClientRequestURI": "/service?token=private-raw-secret", "EdgeResponseStatus": 200,
           "ClientRequestUserAgent": "Mozilla/5.0 (compatible; GPTBot/1.1)", "ClientIP": "192.0.2.77",
           "ClientRequestReferer": "private-raw-secret"}
    row.update(changes)
    return json.dumps(row)


class CloudflareAdapterTests(SimpleTestCase):
    def test_keeps_only_bot_rows_of_the_origin_drops_private_fields_and_counts_the_rest(self):
        content = "\n".join([
            line(),
            line(ClientRequestUserAgent="Mozilla/5.0 Firefox", VerifiedBotCategory="Search Engine Crawler"),
            line(ClientRequestUserAgent="curl/8", BotScore=5),
            line(ClientRequestUserAgent="Mozilla/5.0 Firefox", BotScore=90),
            line(ClientRequestUserAgent="Mozilla/5.0 Firefox"),
            line(ClientRequestHost="other.example.invalid"),
            ""]).encode()
        body, report = convert(content, origin=ORIGIN)
        self.assertEqual(report, {"format": "cloudflare_logpush", "rows_read": 6, "rows_kept": 3,
            "dropped_not_bot": 2, "dropped_other_host": 1, "mapping": "pending_confirmation"})
        rows = [json.loads(row) for row in body.decode().split("\n")]
        self.assertEqual(len(rows), 3)
        self.assertEqual(set(rows[0]), {"timestamp", "origin", "target", "status", "user_agent"})
        self.assertEqual(rows[0]["origin"], ORIGIN)
        for secret in ("192.0.2.77", "ClientIP", "Referer"):
            self.assertNotIn(secret, body.decode())

    def test_accepts_rfc3339_unix_seconds_and_unix_nanoseconds(self):
        for value in ("2026-11-20T10:00:00.123456789Z", "2026-11-20T11:00:00+01:00", 1795168800, "1795168800",
                      1795168800123456789):
            body, _ = convert(line(EdgeStartTimestamp=value).encode(), origin=ORIGIN)
            stamp = json.loads(body)["timestamp"]
            self.assertTrue(stamp.endswith("+00:00"), stamp)
        self.assertEqual(json.loads(convert(line(EdgeStartTimestamp="2026-11-20T11:00:00+01:00").encode(),
                                            origin=ORIGIN)[0])["timestamp"], "2026-11-20T10:00:00+00:00")

    def test_bad_input_fails_with_categorical_errors_only(self):
        cases = {
            "invalid_json": "{not json}",
            "invalid_row_fields": json.dumps({"EdgeStartTimestamp": "2026-11-20T10:00:00Z"}),
            "invalid_timestamp": line(EdgeStartTimestamp="yesterday"),
            "invalid_request_fields": line(EdgeResponseStatus=True),
            "no_bot_requests": line(ClientRequestUserAgent="Mozilla/5.0 Firefox"),
            "empty_log": "\n\n",
        }
        for code, content in cases.items():
            with self.assertRaises(BotLogError, msg=code) as caught:
                convert(content.encode(), origin=ORIGIN)
            self.assertEqual(str(caught.exception), code)
        with self.assertRaises(BotLogError) as caught:
            convert(b'{"EdgeStartTimestamp": 1, "EdgeStartTimestamp": 2}', origin=ORIGIN)
        self.assertEqual(str(caught.exception), "duplicate_json_key")
        with self.assertRaises(BotLogError) as caught:
            convert(line(BotScore="5").encode(), origin=ORIGIN)
        self.assertEqual(str(caught.exception), "invalid_row_fields")


class CloudflareIntakeTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        self.owner = get_user_model().objects.create_user("cf-log@example.invalid", password="test-password")
        EmailAddress.objects.create(user=self.owner, email=self.owner.email, verified=True, primary=True)
        self.org = create_organization(user=self.owner, name="Fixture cloudflare logs")
        self.project = create_project(organization=self.org, user=self.owner, name="Fixture site", canonical_origin=ORIGIN)
        ProjectOriginVerification.objects.create(organization=self.org, project=self.project, origin=ORIGIN,
            challenge_digest="a" * 64, state="verified", verified_at=timezone.now())
        crawl = JobRun.objects.create(project=self.project, organization=self.org, actor=self.owner, handler="crawl_site",
            input_snapshot={"seeds": [ORIGIN + "/service"], "page_limit": 1}, method_version="crawl-http-v1")
        crawl.status = "running"; crawl.save()
        run = CrawlRun.objects.create(project=self.project, organization=self.org, job=crawl, page_limit=1,
            pages_attempted=1, pages_observed=1, completed_at=timezone.now(), discovery={})
        CrawlPageSnapshot.objects.create(crawl_run=run, project=self.project, requested_url=ORIGIN + "/service",
            final_url=ORIGIN + "/service", status_code=200)
        crawl.status = "succeeded"; crawl.save()
        self.inventory = build_indexation_evidence(run.pk)
        self.end = timezone.now().replace(microsecond=0)
        self.start = self.end - timedelta(days=1)
        stamp = (self.end - timedelta(hours=1)).isoformat()
        self.content = "\n".join([line(EdgeStartTimestamp=stamp, EdgeResponseStatus=404),
            line(EdgeStartTimestamp=stamp, ClientRequestUserAgent="Mozilla/5.0 Firefox"),
            line(EdgeStartTimestamp=stamp, ClientRequestHost="other.example.invalid")]).encode()
        self.path = f"/api/organizations/{self.org.pk}/projects/{self.project.pk}/bot-logs/"
        self.headers = {"HTTP_X_LOG_ORIGIN": ORIGIN, "HTTP_X_LOG_INVENTORY": str(self.inventory.pk),
            "HTTP_X_LOG_START": self.start.isoformat(), "HTTP_X_LOG_END": self.end.isoformat(),
            "HTTP_X_LOG_AUTHORIZATION": "true", "HTTP_X_LOG_REQUEST": "cf-fixture", "HTTP_X_LOG_FORMAT": "cloudflare_logpush"}
        cache.clear()

    def test_cloudflare_upload_stores_only_bot_evidence_hashes_the_original_and_enforces_roles_and_tenancy(self):
        owner = Client(); owner.force_login(self.owner)
        with patch("jobs.services.dispatch_pending"):
            response = owner.post(self.path, self.content, content_type="application/x-ndjson", **self.headers)
        self.assertEqual(response.status_code, 202, response.content)
        body = response.json()
        self.assertEqual((body["adapter"]["rows_read"], body["adapter"]["rows_kept"], body["adapter"]["dropped_not_bot"],
                          body["adapter"]["dropped_other_host"]), (3, 1, 1, 1))
        job = JobRun.objects.get(pk=body["job"]["id"], handler=HANDLER)
        summary = job.input_snapshot["summary"]
        validate_summary(summary)
        self.assertEqual(summary["rows_seen"], 1)
        self.assertEqual(summary["source_sha256"], sha256(self.content).hexdigest())
        self.assertEqual(summary["groups"][0]["agent"], "GPTBot")
        self.assertEqual(summary["groups"][0]["known_url"], ORIGIN + "/service")
        execute_bot_log_import(job.pk)
        detail = owner.get(self.path + f"{job.pk}/")
        self.assertTrue(detail.json()["job"]["evidence"])
        for secret in ("private-raw-secret", "192.0.2.77", "other.example.invalid"):
            self.assertNotIn(secret, detail.content.decode())
        # A format the importer does not know is refused; the plain JSONL path is unchanged.
        bad = owner.post(self.path, self.content, content_type="application/x-ndjson",
                         **{**self.headers, "HTTP_X_LOG_FORMAT": "apache", "HTTP_X_LOG_REQUEST": "cf-bad"})
        self.assertEqual(bad.status_code, 409)
        # Role and tenancy: a viewer cannot upload, another organization's manager sees 404.
        viewer = get_user_model().objects.create_user("cf-viewer@example.invalid", password="test-password")
        OrganizationMembership.objects.create(organization=self.org, user=viewer, role="viewer")
        viewer_client = Client(); viewer_client.force_login(viewer)
        self.assertEqual(viewer_client.post(self.path, self.content, content_type="application/x-ndjson",
                                            **{**self.headers, "HTTP_X_LOG_REQUEST": "cf-viewer"}).status_code, 403)
        other = get_user_model().objects.create_user("cf-other@example.invalid", password="test-password")
        EmailAddress.objects.create(user=other, email=other.email, verified=True, primary=True)
        foreign_org = create_organization(user=other, name="Foreign cloudflare fixture")
        foreign = create_project(organization=foreign_org, user=other, name="Foreign", canonical_origin="https://foreign.example.invalid")
        foreign_client = Client(); foreign_client.force_login(other)
        foreign_path = f"/api/organizations/{self.org.pk}/projects/{self.project.pk}/bot-logs/"
        self.assertEqual(foreign_client.post(foreign_path, self.content, content_type="application/x-ndjson",
                                             **{**self.headers, "HTTP_X_LOG_REQUEST": "cf-foreign"}).status_code, 404)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
        self.assertTrue(foreign.pk)
