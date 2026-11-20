from django.test import Client, SimpleTestCase, TestCase, override_settings

from config.test_foundations import TEST_STORAGES
from providers.adapters import ProviderResponse
from tenancy.models import MembershipRole, OrganizationMembership
from . import test_visibility_entities as entity_fixtures
from .visibility_compare import deciding_changes, pair_state


class VisibilityComparePairTests(SimpleTestCase):
    def test_pair_states_eligibility_and_only_deciding_context_changes_block(self):
        yes, no = {"mentioned": True, "exclusion": ""}, {"mentioned": False, "exclusion": ""}
        self.assertEqual(pair_state(None, yes, deciding=None), ("no_baseline", "no_earlier_sample"))
        self.assertEqual(pair_state(None, yes, deciding=None, baseline_loaded=False), ("no_baseline", "baseline_not_loaded"))
        self.assertEqual(pair_state(no, yes, deciding=[]), ("improved", ""))
        self.assertEqual(pair_state(yes, no, deciding=[]), ("declined", ""))
        self.assertEqual(pair_state(no, no, deciding=[]), ("unchanged", ""))
        self.assertEqual(pair_state({"mentioned": None, "exclusion": "unevaluated"}, yes, deciding=[]),
            ("not_comparable", "sample_not_eligible"))
        context = {field: "same" for field in ("prompt_sha256", "prompt_group", "prompt_method", "collection_method",
            "surface", "mode", "provider_id", "requested_model", "returned_model", "max_output_tokens", "requested_market",
            "requested_language", "brand_aliases", "origins", "entity_method", "set_revision", "model_revision",
            "credential_revision", "account_id", "repeat_policy", "entity_context_sha256", "human_context_sha256")}
        noise = {**context, "set_revision": 3, "model_revision": "later", "credential_revision": "rotated",
            "entity_context_sha256": "config-revision-3", "human_context_sha256": "config-revision-3", "repeat_policy": None}
        self.assertEqual(deciding_changes(context, noise), [])
        self.assertEqual(pair_state(no, yes, deciding=deciding_changes(context, noise)), ("improved", ""))
        changed = deciding_changes(context, {**noise, "returned_model": "new-snapshot"})
        self.assertEqual(changed, ["returned_model"])
        self.assertEqual(pair_state(no, yes, deciding=changed), ("not_comparable", "context_changed"))


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class VisibilityCompareApiTests(TestCase):
    fixture_project = entity_fixtures.VisibilityEntityTests.fixture_project
    queue = entity_fixtures.VisibilityEntityTests.queue
    execute = entity_fixtures.VisibilityEntityTests.execute
    sample = entity_fixtures.VisibilityEntityTests.sample
    review = entity_fixtures.VisibilityEntityTests.review

    def setUp(self): entity_fixtures.fixture(self)

    def test_viewer_reads_mention_change_per_prompt_and_engine_of_this_project_only(self):
        first = self.sample("Synthetic Brand is one option.", "compare-first")
        self.review(first)
        second = self.sample("Ask several local providers.", "compare-second")
        self.review(second)
        branded = self.queue("compare-branded", prompt_key="branded-service")
        self.execute(branded, lambda **_: ProviderResponse("Synthetic Brand.", None, (), "req_ok", "resp_ok", 12, 5, "fixture-model"))
        branded.refresh_from_db()
        base = "/api/organizations/{}/projects/{}/visibility-history/compare/"
        path = base.format(self.project.organization_id, self.project.pk)
        browser = Client()
        self.assertEqual(browser.get(path).status_code, 401)
        browser.force_login(self.other)
        self.assertEqual(browser.get(path).status_code, 404)
        foreign = browser.get(base.format(self.foreign_project.organization_id, self.foreign_project.pk))
        self.assertEqual(foreign.status_code, 200)
        self.assertEqual(foreign.json()["rows"], [])
        OrganizationMembership.objects.create(organization=self.project.organization, user=self.other, role=MembershipRole.VIEWER)
        response = browser.get(path)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        report = response.json()
        rows = {row["prompt_key"]: row for row in report["rows"]}
        self.assertEqual(set(rows), {"neutral-service", "branded-service"})
        neutral = rows["neutral-service"]
        self.assertEqual((neutral["state"], neutral["reason"]), ("declined", ""))
        self.assertEqual((neutral["previous"]["sample_id"], neutral["previous"]["mentioned"]), (first.pk, True))
        self.assertEqual((neutral["current"]["sample_id"], neutral["current"]["mentioned"]), (second.pk, False))
        self.assertEqual(neutral["deciding_changes"], [])
        self.assertEqual(neutral["requested_model"], "fixture-model")
        self.assertEqual(neutral["citation"]["state"], "unavailable")
        branded_row = rows["branded-service"]
        self.assertEqual((branded_row["state"], branded_row["reason"]), ("no_baseline", "no_earlier_sample"))
        self.assertEqual(branded_row["current"]["exclusion"], "unevaluated")
        self.assertEqual((report["counts"]["declined"], report["counts"]["no_baseline"]), (1, 1))
        self.assertEqual(report["citation_measurement"], "unavailable")
        self.assertFalse(report["scope"]["has_more"])
        self.assertEqual(browser.get(path + "?before=1").status_code, 400)
        self.assertEqual(browser.post(path, {}).status_code, 405)
