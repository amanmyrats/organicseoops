import json

from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.test import Client, override_settings, TransactionTestCase

from config.test_foundations import TEST_STORAGES
from . import competitor_synthesis_api as api, competitor_topics_job as topics
from . import test_competitor_topics_job as fixtures
from .models import JobRun


@override_settings(STORAGES=TEST_STORAGES, DEBUG=True, SECURE_SSL_REDIRECT=False,
    CACHES={"default":{"BACKEND":"django.core.cache.backends.locmem.LocMemCache","LOCATION":"competitor-topics-api"}})
class CompetitorTopicsApiTests(TransactionTestCase):
    queue=fixtures.CompetitorTopicsJobTests.queue
    transport=fixtures.CompetitorTopicsJobTests.transport
    collected=fixtures.CompetitorTopicsJobTests.collected
    input_data=fixtures.CompetitorTopicsJobTests.input_data
    response=fixtures.CompetitorTopicsJobTests.response
    request=fixtures.CompetitorTopicsJobTests.request

    def setUp(self):
        fixtures.CompetitorTopicsJobTests.setUp(self)
        cache.clear()
        self.client=Client(enforce_csrf_checks=True); self.client.force_login(self.admin)
        self.client.get("/_allauth/browser/v1/auth/session",secure=True)
        self.csrf=self.client.cookies["csrftoken"].value
        self.base=f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/competitor-heading-topics/"

    def post(self,suffix="",data=None):
        return self.client.post(self.base+suffix,json.dumps(self.input if data is None else data),content_type="application/json",
            secure=True,HTTP_X_CSRFTOKEN=self.csrf,HTTP_REFERER="https://testserver/")

    def command(self,key="topics-api-request"):
        preview=self.post("selection/"); self.assertEqual(preview.status_code,200,preview.content)
        self.assertEqual(api._digest(preview.json()["selection"]),preview.json()["selection_digest"])
        return {**self.input,"idempotency_key":key,"selection_digest":preview.json()["selection_digest"]}

    def test_exact_single_digest_csrf_json_query_role_and_cross_pair_family_denials(self):
        source=self.collected("topics-api-strict"); self.input=self.input_data(source); command=self.command()
        self.assertEqual(self.client.post(self.base,json.dumps(command),content_type="application/json",secure=True).status_code,403)
        for change in ({"max_cost_usd":"0.020000"},{"max_output_tokens":513},{"ai_processing_permission":False},
            {"allow_free":1},{"job_id":True},{"job_id":str(source.pk)},{"model_id":True},{"previous_job_id":source.pk},
            {"current_job_id":source.pk},{"raw_prompt":"private"},{"selection_digest":"a"*64}):
            cache.clear()  # Independent validation cases; the dedicated budget test retains real limits.
            with self.subTest(change=change): self.assertIn(self.post(data={**command,**change}).status_code,(403,409))
        self.assertFalse(JobRun.objects.filter(handler=topics.HANDLER).exists())
        for body in ('{"model_id":1,"model_id":2}','{','[]','null','{"model_id":NaN}'," "*2049):
            cache.clear()
            result=self.client.post(self.base,body,content_type="application/json",secure=True,HTTP_X_CSRFTOKEN=self.csrf,HTTP_REFERER="https://testserver/")
            self.assertEqual(result.status_code,409)
        self.assertEqual(self.post("?posted=1",command).status_code,400)
        for query in ("?extra=1","?idempotency_key=key&idempotency_key=key"):
            self.assertEqual(self.client.get(self.base+query,secure=True).status_code,409)
        self.assertEqual(self.client.get(self.base+"selection/",secure=True).status_code,405)
        self.assertEqual(Client().get(self.base,secure=True).status_code,401)
        self.client.force_login(self.foreign); self.assertEqual(self.client.get(self.base,secure=True).status_code,404)
        self.client.force_login(self.admin)
        self.assertEqual(self.client.get(self.base+f"{source.pk}/",secure=True).status_code,403)
        job_id=self.post(data=command).json()["job"]["id"]
        for family in ("competitor-syntheses","competitor-heading-syntheses"):
            base=self.base.replace("competitor-heading-topics",family)
            self.assertEqual(self.client.get(base+f"{job_id}/",secure=True).status_code,403)
            self.assertEqual(self.client.post(base+"selection/",json.dumps(self.input),content_type="application/json",secure=True,
                HTTP_X_CSRFTOKEN=self.csrf,HTTP_REFERER="https://testserver/").status_code,409)
        EmailAddress.objects.filter(user=self.admin).update(verified=False)
        self.assertEqual(self.client.get(self.base,secure=True).status_code,403)
