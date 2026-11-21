from datetime import timedelta, timezone as dt_timezone
from hashlib import sha256
import json
from unittest.mock import patch
from urllib.parse import quote

from django.test import Client, SimpleTestCase

from .bot_log_import import HANDLER, execute_bot_log_import
from .bot_log_providers import CLOUDFRONT, FASTLY, FASTLY_FORMAT, VERCEL, convert
from .bot_log_cloudflare import convert as convert_cloudflare
from .bot_logs import BotLogError, validate_summary
from .models import JobRun
from .test_bot_log_cloudflare import CloudflareIntakeTests, ORIGIN

HOST = "log.example.invalid"
BOT = "Mozilla/5.0 (compatible; GPTBot/1.1)"
PRIVATE = "private-raw-secret"


def vercel(**proxy):
    row = {"timestamp": 1795168800123, "source": "edge", "proxy": {
        "timestamp": 1795168800123, "host": HOST, "path": "/service?token=" + PRIVATE, "userAgent": [BOT],
        "statusCode": 200, "clientIp": "192.0.2.77", "referer": PRIVATE}}
    row["proxy"].update(proxy)
    return json.dumps(row)


def fastly(**changes):
    row = {"timestamp": "2026-11-20T10:00:00Z", "host": HOST, "url": "/service", "status": 200, "user_agent": BOT,
           "client_ip": "192.0.2.77"}
    row.update(changes)
    return json.dumps(row)


def cloudfront(*rows, fields="date time cs(Host) cs-uri-stem sc-status cs(User-Agent) c-ip cs(Referer)"):
    lines = ["#Version: 1.0", "#Fields: " + fields]
    for row in rows:
        lines.append("\t".join(row))
    return "\n".join(lines)


def cf_row(agent=BOT, host=HOST, status="200", path="/service"):
    return ("2026-11-20", "10:00:00", host, path, status, quote(agent), "192.0.2.77", PRIVATE)


class ProviderAdapterTests(SimpleTestCase):
    def check(self, fmt, content, rows, report):
        body, got = convert(fmt, content.encode(), origin=ORIGIN)
        self.assertEqual(got, {"format": fmt, "mapping": "pending_confirmation", "dropped_not_request": 0, **report})
        parsed = [json.loads(row) for row in body.decode().split("\n")]
        self.assertEqual(len(parsed), rows)
        for row in parsed:
            self.assertEqual(set(row), {"timestamp", "origin", "target", "status", "user_agent"})
            self.assertNotIn("provider_category", row)
            self.assertTrue(row["timestamp"].endswith("+00:00"))
        for secret in ("192.0.2.77", PRIVATE, "clientIp", "token="):
            self.assertNotIn(secret, body.decode())
        return parsed

    def test_vercel_keeps_ai_agent_requests_of_the_origin_and_counts_the_rest(self):
        content = "\n".join([vercel(), vercel(userAgent=["Mozilla/5.0 Firefox"]), vercel(host="other.example.invalid"),
                             json.dumps({"timestamp": 1795168800123, "source": "lambda", "message": PRIVATE}),
                             vercel(statusCode=-1), vercel(userAgent=["curl/8", "GPTBot/1.1"])])
        rows = self.check(VERCEL, content, 2, {"rows_read": 6, "rows_kept": 2, "dropped_not_bot": 1,
                                               "dropped_other_host": 1, "dropped_not_request": 2})
        self.assertEqual(rows[0]["timestamp"], "2026-11-20T10:00:00.123000+00:00")
        self.assertEqual(rows[0]["status"], 200)
        # The same rows as one JSON array are read the same way.
        array = "[" + ",".join(content.split("\n")) + "]"
        self.assertEqual(convert(VERCEL, array.encode(), origin=ORIGIN)[0], convert(VERCEL, content.encode(), origin=ORIGIN)[0])

    def test_cloudfront_reads_the_fields_header_decodes_the_agent_and_drops_private_columns(self):
        content = cloudfront(cf_row(), cf_row(agent="Mozilla/5.0 Firefox"), cf_row(host="other.example.invalid"),
                             cf_row(status="000"), cf_row(path="/a b"))
        rows = self.check(CLOUDFRONT, content, 2, {"rows_read": 5, "rows_kept": 2, "dropped_not_bot": 1,
                                                   "dropped_other_host": 1, "dropped_not_request": 1})
        self.assertEqual(rows[0]["user_agent"], BOT)
        self.assertEqual(rows[0]["timestamp"], "2026-11-20T10:00:00+00:00")
        # Columns may come in another order, as long as every required one is named.
        reordered = cloudfront(("200", quote(BOT), "/service", HOST, "10:00:00", "2026-11-20"),
                               fields="sc-status cs(User-Agent) cs-uri-stem cs(Host) time date")
        self.assertEqual(json.loads(convert(CLOUDFRONT, reordered.encode(), origin=ORIGIN)[0])["target"], "/service")

    def test_fastly_reads_the_documented_json_line_and_ignores_extra_fields(self):
        content = "\n".join([fastly(), fastly(user_agent="Mozilla/5.0 Firefox"), fastly(host="other.example.invalid"),
                             fastly(status="404", timestamp=1795168800)])
        rows = self.check(FASTLY, content, 2, {"rows_read": 4, "rows_kept": 2, "dropped_not_bot": 1, "dropped_other_host": 1})
        self.assertEqual(rows[1]["status"], 404)
        self.assertIn("req.http.User-Agent", FASTLY_FORMAT)
        self.assertNotIn("req.http.Cookie", FASTLY_FORMAT)

    def test_bad_input_fails_with_categorical_errors_only_and_a_hostile_agent_is_dropped_not_kept(self):
        cases = [
            (VERCEL, "{not json}", "invalid_json"),
            (VERCEL, json.dumps({"proxy": {"host": HOST}}), "invalid_row_fields"),
            (VERCEL, vercel(timestamp=5), "invalid_timestamp"),
            (VERCEL, vercel(statusCode=True), "invalid_request_fields"),
            (VERCEL, vercel(path="service"), "invalid_request_fields"),
            (VERCEL, "[1]", "invalid_row_fields"),
            (VERCEL, "\n\n", "empty_log"),
            (VERCEL, vercel(userAgent=["Firefox"]), "no_bot_requests"),
            (FASTLY, json.dumps({"host": HOST}), "invalid_row_fields"),
            (FASTLY, fastly(timestamp="yesterday"), "invalid_timestamp"),
            (FASTLY, fastly(url="//evil.example.invalid/"), "invalid_request_fields"),
            (CLOUDFRONT, "\t".join(cf_row()), "invalid_row_fields"),
            (CLOUDFRONT, cloudfront(cf_row(), fields="date time"), "invalid_row_fields"),
            (CLOUDFRONT, cloudfront(cf_row()[:3]), "invalid_row_fields"),
            (CLOUDFRONT, cloudfront(("2026-13-45", "10:00:00", HOST, "/service", "200", quote(BOT), "-", "-")), "invalid_timestamp"),
        ]
        for fmt, content, code in cases:
            with self.assertRaises(BotLogError, msg=(fmt, code)) as caught:
                convert(fmt, content.encode(), origin=ORIGIN)
            self.assertEqual(str(caught.exception), code)
        with self.assertRaises(BotLogError) as caught:
            convert(VERCEL, b'{"proxy": 1, "proxy": 2}', origin=ORIGIN)
        self.assertEqual(str(caught.exception), "duplicate_json_key")
        with self.assertRaises(BotLogError) as caught:
            convert("apache", b"x", origin=ORIGIN)
        self.assertEqual(str(caught.exception), "invalid_source")
        # A user agent carrying a control character cannot name an agent: its row is dropped, the batch still counts.
        _body, report = convert(CLOUDFRONT, cloudfront(cf_row(), cf_row(agent="GPTBot/1.1\nx")).encode(), origin=ORIGIN)
        self.assertEqual((report["rows_kept"], report["dropped_not_bot"]), (1, 1))

    def test_cloudflare_dispatch_is_unchanged(self):
        content = json.dumps({"EdgeStartTimestamp": "2026-11-20T10:00:00Z", "ClientRequestHost": HOST,
                              "ClientRequestURI": "/service", "EdgeResponseStatus": 200, "ClientRequestUserAgent": BOT}).encode()
        self.assertEqual(convert("cloudflare_logpush", content, origin=ORIGIN), convert_cloudflare(content, origin=ORIGIN))


class ProviderIntakeTests(CloudflareIntakeTests):
    # The inherited Cloudflare test is not repeated here.
    test_cloudflare_upload_stores_only_bot_evidence_hashes_the_original_and_enforces_roles_and_tenancy = None

    def test_each_provider_upload_stores_a_v2_summary_with_its_label_and_the_original_hash(self):
        owner = Client(); owner.force_login(self.owner)
        moment = (self.end - timedelta(hours=1)).astimezone(dt_timezone.utc)  # inside the window the fixture uploads
        millis, day, clock = int(moment.timestamp() * 1000), moment.strftime("%Y-%m-%d"), moment.strftime("%H:%M:%S")
        uploads = {
            VERCEL: "\n".join([vercel(timestamp=millis), vercel(timestamp=millis, host="other.example.invalid")]),
            FASTLY: "\n".join([fastly(timestamp=f"{day}T{clock}Z"), fastly(timestamp=f"{day}T{clock}Z", host="other.example.invalid")]),
            CLOUDFRONT: cloudfront((day, clock, HOST, "/service", "200", quote(BOT), "-", "-"),
                                   (day, clock, "other.example.invalid", "/service", "200", quote(BOT), "-", "-")),
        }
        for name, text in uploads.items():
            content = text.encode()
            headers = {**self.headers, "HTTP_X_LOG_FORMAT": name, "HTTP_X_LOG_REQUEST": "prov-" + name[:10]}
            with patch("jobs.services.dispatch_pending"):
                response = owner.post(self.path, content, content_type="application/x-ndjson", **headers)
            self.assertEqual(response.status_code, 202, (name, response.content))
            adapter = response.json()["adapter"]
            self.assertEqual((adapter["format"], adapter["rows_kept"], adapter["dropped_other_host"]), (name, 1, 1))
            job = JobRun.objects.get(pk=response.json()["job"]["id"], handler=HANDLER)
            summary = job.input_snapshot["summary"]
            validate_summary(summary)
            self.assertEqual((summary["summary_version"], summary["source"]["label"], summary["rows_seen"]), (2, name, 1))
            self.assertEqual(summary["source_sha256"], sha256(content).hexdigest())
            self.assertEqual((summary["groups"][0]["agent"], summary["groups"][0]["provider_category"]), ("GPTBot", None))
            execute_bot_log_import(job.pk)
            detail = owner.get(self.path + f"{job.pk}/").content.decode()
            for secret in (PRIVATE, "192.0.2.77", "other.example.invalid"):
                self.assertNotIn(secret, detail)
        # A viewer is still refused for a provider format.
        from django.contrib.auth import get_user_model
        from tenancy.models import OrganizationMembership
        viewer = get_user_model().objects.create_user("prov-viewer@example.invalid", password="test-password")
        OrganizationMembership.objects.create(organization=self.org, user=viewer, role="viewer")
        client = Client(); client.force_login(viewer)
        self.assertEqual(client.post(self.path, b"x", content_type="application/x-ndjson",
                                     **{**self.headers, "HTTP_X_LOG_FORMAT": FASTLY, "HTTP_X_LOG_REQUEST": "prov-viewer"}).status_code, 403)
