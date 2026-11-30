import json

from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_synthesis_api as api
from . import competitor_headings_synthesis_job as synthesis
from . import test_competitor_headings_synthesis_job as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "competitor-heading-synthesis-api"}})
class CompetitorHeadingsSynthesisApiTests(TransactionTestCase):
    queue = fixtures.CompetitorHeadingsSynthesisJobTests.queue
    transport = fixtures.CompetitorHeadingsSynthesisJobTests.transport
    collected = fixtures.CompetitorHeadingsSynthesisJobTests.collected
    input_data = fixtures.CompetitorHeadingsSynthesisJobTests.input_data
    pair = fixtures.CompetitorHeadingsSynthesisJobTests.pair
    response = fixtures.CompetitorHeadingsSynthesisJobTests.response
    request = fixtures.CompetitorHeadingsSynthesisJobTests.request

    def setUp(self):
        fixtures.CompetitorHeadingsSynthesisJobTests.setUp(self)
        cache.clear()
        self.client = Client(enforce_csrf_checks=True); self.client.force_login(self.admin)
        self.client.get("/_allauth/browser/v1/auth/session", secure=True)
        self.csrf = self.client.cookies["csrftoken"].value
        self.base = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-heading-syntheses/"

    def post(self, suffix="", data=None):
        return self.client.post(self.base + suffix, json.dumps(self.input if data is None else data), content_type="application/json",
            secure=True, HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")

    def command(self, key="synthesis-api-request"):
        preview = self.post("selection/")
        self.assertEqual(preview.status_code, 200, preview.content)
        self.assertEqual(api._digest(preview.json()["selection"]), preview.json()["selection_digest"])
        return {**self.input, "idempotency_key": key, "selection_digest": preview.json()["selection_digest"]}

    def test_strict_digest_binds_all_input_csrf_query_json_and_current_scope_without_reservation(self):
        before, after = self.pair(); self.input = self.input_data(before, after)
        command = self.command()
        self.assertEqual(self.client.post(self.base, json.dumps(command), content_type="application/json", secure=True).status_code, 403)
        # A different USD ceiling above the same estimate produces identical configuration,
        # but MUST change the command digest because all original inputs are frozen.
        for change in ({"max_cost_usd": "0.020000"}, {"max_output_tokens": 513}, {"ai_processing_permission": False},
            {"allow_free": 1}, {"model_id": True}, {"current_job_id": before.pk}, {"raw_prompt": "private"}, {"selection_digest": "a" * 64}):
            with self.subTest(change=change):
                self.assertIn(self.post(data={**command, **change}).status_code, (403, 409))
        self.assertFalse(JobRun.objects.filter(handler=synthesis.HANDLER).exists())
        for body in ('{"model_id":1,"model_id":2}', '{', '[]', 'null', '{"model_id":NaN}', " " * 2049):
            cache.clear()
            response = self.client.post(self.base, body, content_type="application/json", secure=True,
                HTTP_X_CSRFTOKEN=self.csrf, HTTP_REFERER="https://testserver/")
            self.assertEqual(response.status_code, 409)
        self.assertEqual(self.post("?posted=1", command).status_code, 400)
        for query in ("?extra=1", "?idempotency_key=original-key&idempotency_key=original-key"):
            self.assertEqual(self.client.get(self.base + query, secure=True).status_code, 409)
        self.assertEqual(self.client.get(self.base + "selection/", secure=True).status_code, 405)
        self.assertEqual(Client().get(self.base, secure=True).status_code, 401)
        self.client.force_login(self.foreign); self.assertEqual(self.client.get(self.base, secure=True).status_code, 404)
        self.client.force_login(self.admin)
        EmailAddress.objects.filter(user=self.admin).update(verified=False)
        self.assertEqual(self.client.get(self.base, secure=True).status_code, 403)
