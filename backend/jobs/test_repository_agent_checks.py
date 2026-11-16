import base64
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings

from integrations.repository_transport import RepositoryError
from . import repository_agent as agent
from . import repository_checks as checks
from . import repository_code as code
from . import test_repository_pipeline as pipeline
from .models import JobRun, JobStep

RAW = b"import os\nresult = eval(value)\nprint(result)\n"
FIXED = b"import os\nresult = int(value)\nprint(result)\n"
DIFF = "--- a/app/main.py\n+++ b/app/main.py\n@@ -2 +2 @@\n-result = eval(value)\n+result = int(value)\n"
FILES = [{"name": "app/main.py", "content_b64": base64.b64encode(RAW).decode(), "sha256": sha256(RAW).hexdigest()}]


def agent_result(**patch_changes):
    analysis = {"method": code.METHOD, "nonce": "n3", "status": "succeeded", "scope": code.SCOPE, "rules": code.RULES,
        "manifests": [{"name": FILES[0]["name"], "sha256": FILES[0]["sha256"]}],
        "coverage": {"parse_state": "parsed", "line_count": 3, "node_count": 20, "observed_patterns": 1,
                     "retained_observations": 1, "omitted_observations": 0},
        "observations": [{"rule": "eval_call_syntax", "line": 2, "column": 10}]}
    patch = {"diff": DIFF, "reason": "Replace eval with int for numeric input.", "result_sha256": sha256(FIXED).hexdigest(),
        "context_matched": True, "checks": "unrun", **patch_changes}
    return {"method": agent.METHOD, "nonce": "n3", "status": "succeeded", "analysis": analysis, "patch": patch}


class RepositoryAgentBoundaryTests(SimpleTestCase):
    def test_agent_input_requires_every_disclosure_acknowledgement(self):
        data = {"finding_id": 1, "model_id": 2, "account_id": 3, "max_output_tokens": 1024, "max_cost_usd": "0.50",
            "instruction": "Replace eval with a safe parser.", "acknowledge_source_disclosure": True,
            "acknowledge_retained_diff": True, "acknowledge_unrun_checks": True}
        agent.validate_input(data)
        for changes in ({"acknowledge_unrun_checks": False}, {"acknowledge_source_disclosure": 1}, {"max_output_tokens": 8192},
                        {"finding_id": 0}, {"model_id": True}, {"instruction": ""}, {"instruction": "use ghp_" + "a" * 30}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                agent.validate_input({**data, **changes})

    @override_settings(REPOSITORY_PATCH_ENABLED=False, REPOSITORY_PATCH_REVIEW_REFERENCE="review-2026-10")
    def test_agent_stays_disabled_until_configured(self):
        with self.assertRaises(ValidationError):
            agent.configuration()
        with self.settings(REPOSITORY_PATCH_ENABLED=True, REPOSITORY_PATCH_REVIEW_REFERENCE="bad ref"), self.assertRaises(ValidationError):
            agent.configuration()
        with self.settings(REPOSITORY_PATCH_ENABLED=True):
            self.assertEqual(agent.configuration()["agent_method"], agent.METHOD)

    def test_model_context_carries_only_the_selected_lf_source(self):
        job = SimpleNamespace(config_snapshot={"finding_context": {"id": 1, "fingerprint": "f" * 64, "detector": "python_eval",
            "subject": "app/main.py:2"}}, input_snapshot={"instruction": "Use int."})
        context = agent.request_context(job, FILES)
        self.assertEqual((context["source"], context["finding"]), (RAW.decode(), {"detector": "python_eval", "subject": "app/main.py:2"}))
        crlf = RAW.replace(b"\n", b"\r\n")
        for files in ([], FILES * 2, [{**FILES[0], "sha256": "0" * 64}],
                      [{**FILES[0], "content_b64": base64.b64encode(crlf).decode(), "sha256": sha256(crlf).hexdigest()}]):
            with self.subTest(files=len(files)), self.assertRaises(RepositoryError):
                agent.request_context(job, files)

    def test_agent_results_must_match_nonce_unrun_checks_and_the_applied_bytes(self):
        analysis, patch = agent.validate_result(agent_result(), nonce="n3", files=FILES)
        self.assertEqual((patch["checks"], analysis["coverage"]["line_count"]), ("unrun", 3))
        for bad in (agent_result(checks="passed"), agent_result(result_sha256=sha256(RAW).hexdigest()),
                    agent_result(context_matched=False), agent_result(diff=DIFF.replace("+++ b/app/main.py", "+++ b/app/other.py")),
                    {**agent_result(), "nonce": "other"}, {**agent_result(), "status": "failed"}):
            with self.subTest(bad=str(bad["patch"])[-50:]), self.assertRaises((RepositoryError, ValidationError)):
                agent.validate_result(bad, nonce="n3", files=FILES)


class RepositoryCheckBoundaryTests(SimpleTestCase):
    data = {"analysis_job_id": 1, "draft_id": 2, "review_id": 3, "source_path": "app/main.py", "check_path": "checks/run.py",
        "support_paths": ["app/a.py", "app/b.py"], "acknowledge_isolated_execution": True}

    def test_check_input_needs_distinct_sorted_paths_and_an_execution_acknowledgement(self):
        checks.validate_input(self.data)
        for changes in ({"acknowledge_isolated_execution": False}, {"support_paths": ["app/b.py", "app/a.py"]},
                        {"check_path": "app/main.py"}, {"support_paths": [f"app/{n}.py" for n in "abcdefg"]},
                        {"check_path": "../run.py"}, {"draft_id": 0}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                checks.validate_input({**self.data, **changes})

    @override_settings(REPOSITORY_CHECK_ENABLED=False, REPOSITORY_CHECK_REVIEW_REFERENCE="review-2026-10")
    def test_execution_stays_disabled_until_its_own_isolation_is_configured(self):
        with self.assertRaises(ValidationError):
            checks.configuration()
        with self.settings(REPOSITORY_CHECK_ENABLED=True):
            self.assertEqual(checks.configuration()["check_method"], checks.METHOD)

    def test_exit_evidence_is_bounded_and_never_claims_more_than_an_exit_code(self):
        job = SimpleNamespace(config_snapshot={"patch_source": {"diff_sha256": "a" * 64}}, input_snapshot={"check_path": "checks/run.py"})
        result = {"outcome": "command_exit_zero", "exit_code": 0, "output_state": "bounded_snapshot",
            "output_sha256": "b" * 64, "output_bytes": 120}
        value = checks.evidence(job, result, FILES, [{"name": "app/main.py", "sha256": "c" * 64}])
        self.assertEqual((value["baseline"], value["raw_output"], value["scope"]), ("unrun", "not_retained", checks.SCOPE))
        self.assertNotIn("content_b64", str(value["candidate_files"]))
        for changes in ({"exit_code": 1}, {"outcome": "command_exit_nonzero"}, {"outcome": "passed"}, {"output_bytes": 70000},
                        {"output_state": "unavailable_or_limit"}, {"output_sha256": "not-a-digest"}, {"exit_code": 256}, {"extra": 1}):
            with self.subTest(changes=changes), self.assertRaises(RepositoryError):
                checks.evidence(job, {**result, **changes}, FILES, [])


@override_settings(**pipeline.RepositoryPublicationWriteTests._overridden_settings)
class RepositoryAgentRelayTests(TransactionTestCase):
    setUp_write = pipeline.RepositoryPublicationWriteTests.setUp
    setUp_consent = pipeline.RepositoryPublicationWriteTests.setUp_consent
    connect = pipeline.RepositoryPublicationWriteTests.connect

    def setUp(self):
        self.setUp_write()
        JobRun.objects.filter(pk=self.job.pk).update(
            input_snapshot={**self.job.input_snapshot, "operation": code.PATCH_OPERATION, "instruction": "Use int.", "max_output_tokens": 512},
            config_snapshot={**self.job.config_snapshot, "credential_revision": 1, "model_revision": 1,
                "finding_context": {"id": 1, "fingerprint": "f" * 64, "detector": "python_eval", "subject": "app/main.py:2"}})
        self.job.refresh_from_db()
        self.sent = []

    def complete(self, response, value=None):
        def create_response(**kwargs):
            kwargs["before_send"]()
            self.sent.append(kwargs["prompt"])
            if isinstance(response, Exception):
                raise response
            return SimpleNamespace(structured=response)
        complete = agent.relay(self.job, FILES, "n4")
        with patch("jobs.repository_analysis._checkpoint", return_value=self.job), \
                patch("jobs.repository_agent.selection", return_value=(None, None, {})), \
                patch("jobs.repository_agent.create_response", side_effect=create_response):
            return complete(value or {"method": agent.METHOD, "nonce": "n4", "context": agent.request_context(self.job, FILES)})

    def step(self):
        return self.job.steps.get(name=agent.ATTEMPT)

    def test_one_model_request_carries_policy_and_untrusted_source_and_is_never_replayed(self):
        value = self.complete({"diff": DIFF, "reason": "Use int."})
        self.assertEqual(value["completion"]["diff"], DIFF)
        self.assertTrue(self.sent[0].startswith(agent.POLICY))
        self.assertIn("result = eval(value)", self.sent[0])
        self.assertEqual((self.step().status, self.step().sequence), ("succeeded", agent.AI_SEQUENCE))
        with self.assertRaises(RepositoryError):
            self.complete({"diff": DIFF, "reason": "again"})
        self.assertEqual(len(self.sent), 1)

    def test_changed_scope_never_reaches_the_model(self):
        with self.assertRaises(RepositoryError):
            self.complete({"diff": DIFF, "reason": "x"}, {"method": agent.METHOD, "nonce": "other", "context": {}})
        self.assertEqual((self.sent, self.job.steps.filter(name=agent.ATTEMPT).count()), ([], 0))

    def test_lost_or_invalid_responses_are_recorded_and_not_retried(self):
        with self.assertRaises(RuntimeError):
            self.complete(RuntimeError("connection reset"))
        self.assertEqual((self.step().status, self.step().error_category), ("failed", "request_outcome_unknown"))
        JobStep.objects.filter(name=agent.ATTEMPT).delete()
        for bad in ({"diff": DIFF}, {"diff": DIFF, "reason": "token ghp_" + "a" * 30}):
            with self.subTest(bad=list(bad)), self.assertRaises(ValidationError):
                self.complete(bad)
            self.assertEqual((self.step().status, self.step().error_category), ("failed", "patch_model_output_unavailable"))
            JobStep.objects.filter(name=agent.ATTEMPT).delete()
