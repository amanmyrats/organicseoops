from datetime import timedelta
import gzip
from hashlib import sha256
import json
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from config.test_foundations import TEST_STORAGES
from tenancy.models import OrganizationMembership, ProjectOriginVerification
from tenancy.services import create_organization, create_project
from .bot_log_import import HANDLER, execute_bot_log_import, source_current
from .bot_log_ingest import issue_credential, revoke_credential
from .bot_logs import MAX_BYTES, validate_summary
from .indexation import build_indexation_evidence
from .models import CrawlPageSnapshot, CrawlRun, JobRun

ORIGIN = "https://push.example.invalid"
PATH = "/api/bot-log-ingest/push/"


def line(stamp, **changes):
    row = {"EdgeStartTimestamp": stamp, "ClientRequestHost": "push.example.invalid",
           "ClientRequestURI": "/service?token=private-raw-secret", "EdgeResponseStatus": 200,
           "ClientRequestUserAgent": "Mozilla/5.0 (compatible; GPTBot/1.1)", "ClientIP": "192.0.2.77"}
    row.update(changes)
    return json.dumps(row)


@override_settings(STORAGES=TEST_STORAGES)
class BotLogPushTests(TransactionTestCase):
    def setUp(self):
        dispatch = patch("jobs.services.dispatch_pending", return_value=False)
        self.addCleanup(dispatch.stop)
        dispatch.start()
        cache.clear()
        self.owner = self.user("push-owner@example.invalid")
        self.org, self.project = self.site(self.owner, "Push fixture", ORIGIN)
        self.credential, self.token = issue_credential(project=self.project, actor=self.owner, origin=ORIGIN,
                                                       source="cloudflare_logpush", request_key="push-key-0001")
        stamp = (timezone.now() - timedelta(hours=1)).replace(microsecond=0).isoformat()
        self.content = "\n".join([line(stamp, EdgeResponseStatus=404), line(stamp, ClientRequestUserAgent="Firefox"),
                                  line(stamp, ClientRequestHost="other.example.invalid")]).encode()

    def user(self, email):
        user = get_user_model().objects.create_user(email, password="test-password")
        EmailAddress.objects.create(user=user, email=email, verified=True, primary=True)
        return user

    def site(self, owner, name, origin):
        org = create_organization(user=owner, name=name)
        project = create_project(organization=org, user=owner, name=name, canonical_origin=origin)
        ProjectOriginVerification.objects.create(organization=org, project=project, origin=origin,
            challenge_digest="a" * 64, state="verified", verified_at=timezone.now())
        crawl = JobRun.objects.create(project=project, organization=org, actor=owner, handler="crawl_site",
            input_snapshot={"seeds": [origin + "/service"], "page_limit": 1}, method_version="crawl-http-v1")
        crawl.status = "running"; crawl.save()
        run = CrawlRun.objects.create(project=project, organization=org, job=crawl, page_limit=1,
            pages_attempted=1, pages_observed=1, completed_at=timezone.now(), discovery={})
        CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=origin + "/service",
            final_url=origin + "/service", status_code=200)
        crawl.status = "succeeded"; crawl.save()
        build_indexation_evidence(run.pk)
        return org, project

    def push(self, body, token=None, gzipped=True, **headers):
        # enforce_csrf_checks proves the endpoint is reachable without a session or CSRF token.
        client = Client(enforce_csrf_checks=True)
        if token is not False:
            headers.setdefault("HTTP_AUTHORIZATION", f"Bearer {token or self.token}")
        if gzipped:
            body = gzip.compress(body)
            headers.setdefault("HTTP_CONTENT_ENCODING", "gzip")
        return client.post(PATH, body, content_type="application/x-ndjson", **headers)

    def test_gzip_push_queues_a_labelled_job_for_the_credential_creator_and_replays_once(self):
        response = self.push(self.content)
        self.assertEqual(response.status_code, 202, response.content)
        body = response.json()
        self.assertEqual((body["stored"], body["replayed"], body["adapter"]["rows_kept"],
                          body["adapter"]["dropped_not_bot"], body["adapter"]["dropped_other_host"]), (True, False, 1, 1, 1))
        self.assertNotIn("job", body)
        job = JobRun.objects.get(handler=HANDLER)
        self.assertEqual((job.project_id, job.actor_id), (self.project.pk, self.owner.pk))
        self.assertEqual(job.config_snapshot["ingest_credential_id"], self.credential.pk)
        summary = job.input_snapshot["summary"]
        validate_summary(summary)
        self.assertEqual((summary["summary_version"], summary["source"]["label"]), (2, "cloudflare_logpush"))
        self.assertEqual(summary["source_sha256"], sha256(self.content).hexdigest())
        self.assertEqual(summary["groups"][0]["known_url"], ORIGIN + "/service")
        self.assertTrue(source_current(job))
        # The same batch again (a provider retry) returns the existing job; no second job or usage unit.
        replay = self.push(self.content)
        self.assertEqual((replay.status_code, replay.json()["replayed"]), (200, True))
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
        self.assertTrue(execute_bot_log_import(job.pk))
        for secret in ("private-raw-secret", "192.0.2.77", "other.example.invalid"):
            self.assertNotIn(secret, json.dumps(JobRun.objects.get(pk=job.pk).output))
        # A batch with no bot request is accepted with nothing stored; plain (uncompressed) bodies work too.
        quiet = self.push(line(timezone.now().replace(microsecond=0).isoformat(), ClientRequestUserAgent="Firefox").encode(),
                          gzipped=False)
        self.assertEqual((quiet.status_code, quiet.json()["stored"]), (200, False))
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)

    def test_bad_missing_query_and_foreign_tokens_never_write_and_a_demoted_creator_is_refused(self):
        stranger = self.user("push-stranger@example.invalid")
        _org, foreign = self.site(stranger, "Push stranger", "https://stranger.example.invalid")
        _foreign_credential, foreign_token = issue_credential(project=foreign, actor=stranger,
            origin="https://stranger.example.invalid", source="cloudflare_logpush", request_key="push-key-0001")
        for token in (False, "obl1_" + "A" * 43, self.token[:-1]):
            self.assertEqual(self.push(self.content, token=token).status_code, 401, token)
        self.assertEqual(self.push(self.content, HTTP_AUTHORIZATION=self.token).status_code, 401)
        query = Client(enforce_csrf_checks=True).post(f"{PATH}?token={self.token}", gzip.compress(self.content),
            content_type="application/x-ndjson", HTTP_CONTENT_ENCODING="gzip")
        self.assertEqual(query.status_code, 400)
        # The stranger's token only ever names the stranger's project: this origin's rows are dropped there.
        foreign_push = self.push(self.content, token=foreign_token)
        self.assertEqual((foreign_push.status_code, foreign_push.json()["stored"]), (200, False))
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # A creator demoted to viewer stops the credential without a revocation.
        OrganizationMembership.objects.filter(organization=self.org, user=self.owner).update(role="viewer")
        self.assertEqual(self.push(self.content).status_code, 401)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())

    def test_revocation_makes_a_queued_push_stale_and_oversized_or_bomb_bodies_are_refused(self):
        self.assertEqual(self.push(self.content).status_code, 202)
        job = JobRun.objects.get(handler=HANDLER)
        # A replay of a batch whose earlier job was cancelled is never reported as stored.
        JobRun.objects.filter(pk=job.pk).update(status="cancelled")
        replay = self.push(self.content).json()
        self.assertEqual((replay["replayed"], replay["stored"], replay["status"]), (True, False, "cancelled"))
        JobRun.objects.filter(pk=job.pk).update(status="queued")
        revoke_credential(project=self.project, actor=self.owner, credential_id=self.credential.pk)
        self.assertFalse(source_current(job))
        self.assertFalse(execute_bot_log_import(job.pk))
        job.refresh_from_db()
        self.assertEqual((job.status, job.error_category), ("cancelled", "source_or_actor_revoked"))
        self.assertEqual(self.push(self.content).status_code, 401)
        live, live_token = issue_credential(project=self.project, actor=self.owner, origin=ORIGIN,
                                            source="cloudflare_logpush", request_key="push-key-0002")
        bomb = gzip.compress(b"\n" * (MAX_BYTES + 1))
        self.assertLess(len(bomb), MAX_BYTES)
        refused = self.push(bomb, token=live_token, gzipped=False, HTTP_CONTENT_ENCODING="gzip")
        self.assertEqual((refused.status_code, refused.json()["error"]), (409, "invalid_upload_size"))
        for headers in ({"HTTP_CONTENT_ENCODING": "br"}, {"CONTENT_TYPE": "multipart/form-data; boundary=x"}):
            self.assertEqual(self.push(self.content, token=live_token, gzipped=False, **headers).status_code, 413, headers)
        self.assertEqual(JobRun.objects.filter(handler=HANDLER).count(), 1)
        self.assertTrue(live.pk)
