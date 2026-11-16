from unittest.mock import patch

from cryptography.fernet import Fernet
from django.core.exceptions import ValidationError
from django.test import SimpleTestCase, TransactionTestCase, override_settings

from integrations.repository_transport import RepositoryError
from integrations import test_repository_oauth as oauth_fixtures
from . import repository_code as code
from . import repository_publication as publication
from .models import JobRun
from .repository_analysis import METHOD, _result, configuration, queue_analysis, validate_input

IMAGE = "ghcr.io/example/runner@sha256:" + "c" * 64
FILES = [{"name": "requirements.txt", "sha256": "d" * 64}]


class RepositoryBoundaryTests(SimpleTestCase):
    def test_source_paths_are_bounded_relative_python_files(self):
        for path in ("app/main.py", "a/b/c/d/e/f.py"):
            code.validate_path(path)
        for path in ("../secret.py", "/abs.py", "main.txt", "a/b/c/d/e/f/g.py", "dir/.hidden/x.py" if False else "di r/x.py", ""):
            with self.subTest(path=path), self.assertRaises(ValidationError):
                code.validate_path(path)

    def test_manifest_results_must_echo_nonce_files_and_reject_secret_like_values(self):
        value = {"method": METHOD, "nonce": "n1", "status": "succeeded", "manifests": FILES, "excluded_or_unsupported": 0,
            "scope": "root_declared_dependencies_only_not_installed_versions_vulnerabilities_or_whole_repository",
            "dependencies": [{"manifest": "requirements.txt", "ecosystem": "pypi", "group": "requirements", "name": "django", "constraint": "==6.1"}]}
        self.assertNotIn("nonce", _result(value, nonce="n1", files=FILES))
        for bad in ({**value, "nonce": "other"}, {**value, "manifests": []},
                    {**value, "dependencies": [{**value["dependencies"][0], "constraint": "https://token@x"}]},
                    {**value, "dependencies": [{**value["dependencies"][0], "name": "ghp_secretvalue"}]},
                    {**value, "dependencies": [{**value["dependencies"][0], "group": "dependencies"}]}):
            with self.subTest(bad=str(bad)[-80:]), self.assertRaises(RepositoryError):
                _result(bad, nonce="n1", files=FILES)

    def test_code_observations_are_counted_consistently_and_never_duplicated(self):
        files = [{"name": "app/main.py", "sha256": "e" * 64}]
        value = {"method": code.METHOD, "nonce": "n2", "status": "succeeded", "manifests": files, "scope": code.SCOPE, "rules": code.RULES,
            "coverage": {"parse_state": "parsed", "line_count": 10, "node_count": 40, "observed_patterns": 1,
                         "retained_observations": 1, "omitted_observations": 0},
            "observations": [{"rule": "eval_call_syntax", "line": 3, "column": 5}]}
        self.assertEqual(code.validate_result(value, nonce="n2", files=files)["observations"], value["observations"])
        for bad in ({**value, "observations": value["observations"] * 2,
                     "coverage": {**value["coverage"], "observed_patterns": 2, "retained_observations": 2}},
                    {**value, "observations": [{"rule": "eval_call_syntax", "line": 30, "column": 1}]},
                    {**value, "coverage": {**value["coverage"], "omitted_observations": 1}}):
            with self.subTest(bad=str(bad)[-60:]), self.assertRaises(RepositoryError):
                code.validate_result(bad, nonce="n2", files=files)

    def test_publication_requires_both_acknowledgements_and_a_plain_base_branch(self):
        data = {"analysis_job_id": 1, "draft_id": 2, "review_id": 3, "source_path": "app/main.py", "check_job_id": 4,
            "write_grant_id": 5, "write_grant_revision": 1, "base_branch": "main", "acknowledge_publish_exact_diff": True,
            "acknowledge_repository_automation": True}
        publication.validate_input(data)
        for changes in ({"acknowledge_repository_automation": False}, {"base_branch": "main..evil"}, {"base_branch": "refs/heads/x.lock"},
                        {"base_branch": "a" * 81}, {"source_path": "../x.py"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                publication.validate_input({**data, **changes})

    def test_publication_receipts_must_match_this_exact_branch_and_draft_pull_request(self):
        from types import SimpleNamespace
        from .models import JobStep
        diff = "f" * 64
        job = SimpleNamespace(handler="analyze_repository", input_snapshot={"operation": publication.OPERATION},
            config_snapshot={"patch_source": {"diff_sha256": diff}, "repository": "example-org/site"})
        def step(sequence, receipt, status=JobStep.Status.SUCCEEDED, **output):
            return SimpleNamespace(job=job, job_id=42, name=publication.ATTEMPT, sequence=sequence, status=status,
                output={"operation": publication.OPERATIONS[sequence - 60], "request_sha256": "a" * 64, "receipt": receipt, **output})
        publication.validate_write_step(step(62, {"ref": f"seoops/review-42-{diff[:12]}", "sha": "b" * 40}))
        publication.validate_write_step(step(63, {"number": 7, "url": "https://github.com/example-org/site/pull/7",
            "base_unchanged": True, "head_sha": "c" * 40, "draft": True}))
        publication.validate_write_step(step(60, None, status=JobStep.Status.FAILED))  # unknown outcome keeps no receipt
        for bad in (step(62, {"ref": "main", "sha": "b" * 40}),
                    step(63, {"number": 7, "url": "https://github.com/other/repo/pull/7", "base_unchanged": True, "head_sha": "c" * 40, "draft": True}),
                    step(63, {"number": 7, "url": "https://github.com/example-org/site/pull/7", "base_unchanged": True, "head_sha": "c" * 40, "draft": False}),
                    step(60, None), step(61, {"sha": "x"}), step(60, {"sha": "d" * 40}, extra=1)):
            with self.subTest(receipt=bad.output), self.assertRaises(ValidationError):
                publication.validate_write_step(bad)

    def test_human_patches_apply_only_to_matching_source_bytes(self):
        from .repository_patches import apply_diff, validate_diff
        raw = b"import os\nresult = eval(value)\nprint(result)\n"
        diff = ("--- a/app/main.py\n+++ b/app/main.py\n@@ -2 +2 @@\n-result = eval(value)\n+result = int(value)\n")
        self.assertEqual(apply_diff(raw, diff, "app/main.py"), b"import os\nresult = int(value)\nprint(result)\n")
        bad = {
            "context mismatch": diff.replace("-result = eval(value)", "-result = exec(value)"),
            "other file": diff.replace("+++ b/app/main.py", "+++ b/app/other.py"),
            "extra command": diff + "rm -rf /\n",
            "secret": diff.replace("int(value)", "call('ghp_" + "a" * 20 + "')"),
            "count mismatch": diff.replace("@@ -2 +2 @@", "@@ -2,2 +2 @@"),
            "beyond source": diff.replace("@@ -2 +2 @@", "@@ -9 +9 @@"),
        }
        for name, value in bad.items():
            with self.subTest(name=name), self.assertRaises(ValidationError):
                apply_diff(raw, value, "app/main.py")
        with self.assertRaises(ValidationError):  # no actual change
            validate_diff("--- a/app/main.py\n+++ b/app/main.py\n@@ -1 +1 @@\n import os\n", "app/main.py", 3)
        with self.assertRaises(ValidationError):  # CRLF source is never matched loosely
            apply_diff(raw.replace(b"\n", b"\r\n"), diff, "app/main.py")

    def test_analysis_and_publication_stay_disabled_until_configured(self):
        with self.assertRaises(ValidationError):
            configuration()
        self.assertFalse(publication.available())
        with override_settings(REPOSITORY_ANALYSIS_ENABLED=True, REPOSITORY_RUNNER_IMAGE="runner:latest",
                REPOSITORY_CONTROLLER_ID="controller-1", REPOSITORY_ISOLATION_REVIEW_REFERENCE="isolation-2026"), \
                self.assertRaises(ValidationError):
            configuration()  # unpinned image


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), DEBUG=True, REPOSITORY_ANALYSIS_ENABLED=True,
    REPOSITORY_RUNNER_IMAGE=IMAGE, REPOSITORY_CONTROLLER_ID="controller-1", REPOSITORY_ISOLATION_REVIEW_REFERENCE="isolation-2026")
class RepositoryQueueTests(TransactionTestCase):
    setUp = oauth_fixtures.RepositoryConsentTests.setUp
    connect = oauth_fixtures.RepositoryConsentTests.connect

    def data(self, grant, **changes):
        return {**dict(grant_id=grant.pk, grant_revision=grant.revision, operation="root_dependency_inventory",
            acknowledge_read_only_analysis=True), **changes}

    def test_queue_binds_the_exact_grant_and_allows_one_unfinished_analysis(self):
        grant = self.connect()
        with self.assertRaises(ValidationError):
            validate_input(self.data(grant, acknowledge_read_only_analysis=False))
        with patch("jobs.tasks.analyze_repository_task.apply_async") as dispatch:
            job = queue_analysis(project=self.project, actor=self.owner, data=self.data(grant), request_key="repo-analysis-001")
        self.assertEqual((job.config_snapshot["commit_sha"], job.config_snapshot["runner_image"]), (grant.commit_sha, IMAGE))
        self.assertEqual(job.config_snapshot["permissions"], {"contents": "read", "metadata": "read"})
        self.assertEqual(dispatch.call_args.kwargs.get("queue"), "repository")
        self.assertEqual(queue_analysis(project=self.project, actor=self.owner, data=self.data(grant), request_key="repo-analysis-001").pk, job.pk)
        with self.assertRaises(ValidationError):
            queue_analysis(project=self.project, actor=self.owner, data=self.data(grant), request_key="repo-analysis-002")
        with self.assertRaises(ValidationError):
            queue_analysis(project=self.project, actor=self.owner, data=self.data(grant, grant_revision=grant.revision + 1),
                request_key="repo-analysis-003")
        self.assertEqual(JobRun.objects.filter(handler="analyze_repository").count(), 1)


class FakeEngine:
    """Disposable sandbox stand-in: echoes a valid root-manifest result and records cleanup."""
    instances = []

    def __init__(self, *, image, controller_id, fail_remove=False):
        self.image, self.controller_id, self.removed, self.fail_remove = image, controller_id, [], fail_remove
        FakeEngine.instances.append(self)

    def run(self, *, name, label, request, checkpoint, **_kwargs):
        checkpoint()
        self.request = request
        return {"method": METHOD, "nonce": request["nonce"], "status": "succeeded", "manifests": request["files"] and [
            {"name": row["name"], "sha256": row["sha256"]} for row in request["files"]], "excluded_or_unsupported": 0,
            "scope": "root_declared_dependencies_only_not_installed_versions_vulnerabilities_or_whole_repository",
            "dependencies": [{"manifest": "requirements.txt", "ecosystem": "pypi", "group": "requirements", "name": "django", "constraint": "==6.1"}]}

    def remove(self, name, label):
        if self.fail_remove:
            from .repository_sandbox import CleanupPending
            raise CleanupPending()
        self.removed.append((name, label))


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), DEBUG=True, REPOSITORY_ANALYSIS_ENABLED=True,
    REPOSITORY_RUNNER_IMAGE=IMAGE, REPOSITORY_CONTROLLER_ID="controller-1", REPOSITORY_ISOLATION_REVIEW_REFERENCE="isolation-2026",
    REPOSITORY_CONTROLLER_HOST=True)
class RepositoryExecutionTests(TransactionTestCase):
    setUp = oauth_fixtures.RepositoryConsentTests.setUp
    connect = oauth_fixtures.RepositoryConsentTests.connect

    def run_analysis(self, engine_factory):
        from .repository_analysis import execute_analysis
        grant = self.connect()
        with patch("jobs.tasks.analyze_repository_task.apply_async"):
            job = queue_analysis(project=self.project, actor=self.owner, data={"grant_id": grant.pk, "grant_revision": grant.revision,
                "operation": "root_dependency_inventory", "acknowledge_read_only_analysis": True}, request_key="repo-exec-0001")
        files = [{"name": "requirements.txt", "sha256": "d" * 64, "content": "django==6.1\n"}]
        with patch("jobs.repository_analysis.Engine", side_effect=engine_factory), \
                patch("jobs.repository_analysis.collect_manifests", return_value=(files, "e" * 40)), \
                patch("jobs.repository_analysis.verify_grant_source", return_value={}):
            result = execute_analysis(job.pk)
        job.refresh_from_db()
        return result, job

    def test_root_inventory_succeeds_only_after_confirmed_sandbox_cleanup(self):
        FakeEngine.instances = []
        result, job = self.run_analysis(lambda **kw: FakeEngine(**kw))
        self.assertTrue(result)
        self.assertEqual((job.status, job.output["cleanup_confirmed"], job.output["tree_sha"]), ("succeeded", True, "e" * 40))
        self.assertEqual(job.output["analysis"]["dependencies"][0]["name"], "django")
        self.assertNotIn("nonce", job.output["analysis"])
        engine = FakeEngine.instances[-1]
        self.assertEqual((engine.image, len(engine.removed)), (IMAGE, 1))

    def test_unconfirmed_cleanup_keeps_the_job_pending_for_controller_recovery(self):
        result, job = self.run_analysis(lambda **kw: FakeEngine(**kw, fail_remove=True))
        self.assertFalse(result)
        self.assertEqual((job.status, job.error_category), ("running", "sandbox_cleanup_pending"))

    @override_settings(REPOSITORY_CONTROLLER_HOST=False)
    def test_misrouted_task_never_runs_on_an_application_host(self):
        result, job = self.run_analysis(lambda **kw: self.fail("no engine on application hosts"))
        self.assertFalse(result)
        self.assertEqual(job.status, "queued")


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),), DEBUG=True, REPOSITORY_ANALYSIS_ENABLED=True,
    REPOSITORY_RUNNER_IMAGE=IMAGE, REPOSITORY_CONTROLLER_ID="controller-1", REPOSITORY_ISOLATION_REVIEW_REFERENCE="isolation-2026")
class RepositoryPublicationWriteTests(TransactionTestCase):
    setUp_consent = oauth_fixtures.RepositoryConsentTests.setUp
    connect = oauth_fixtures.RepositoryConsentTests.connect

    def setUp(self):
        self.setUp_consent()
        grant = self.connect()
        with patch("jobs.tasks.analyze_repository_task.apply_async"):
            self.job = queue_analysis(project=self.project, actor=self.owner, data={"grant_id": grant.pk, "grant_revision": grant.revision,
                "operation": "root_dependency_inventory", "acknowledge_read_only_analysis": True}, request_key="repo-write-0001")
        JobRun.objects.filter(pk=self.job.pk).update(status="running",
            input_snapshot={**self.job.input_snapshot, "write_grant_id": grant.pk, "operation": publication.OPERATION,
                "source_path": "app/main.py"})
        self.job.refresh_from_db()
        self.sent = []

    def github(self, response):
        def request(path, *, token, checkpoint, before_send, write):
            checkpoint(); before_send()
            self.sent.append((path, write["operation"]))
            if isinstance(response, Exception):
                raise response
            return response
        return request

    def write(self, kind, response):
        with patch("jobs.repository_analysis._checkpoint", return_value=self.job), \
                patch("jobs.repository_publication.github_request", side_effect=self.github(response)):
            return publication.write(self.job, kind, "/repos/example-org/site/git/trees", {"tree": []},
                lambda value: {"sha": publication.object_sha(value.get("sha"))})

    def test_each_write_is_sent_once_and_uncertain_outcomes_are_never_replayed(self):
        self.assertEqual(self.write("tree", {"sha": "a" * 40}), {"sha": "a" * 40})
        step = self.job.steps.get(name=publication.ATTEMPT)
        self.assertEqual((step.sequence, step.status, step.output["receipt"]), (60, "succeeded", {"sha": "a" * 40}))
        with self.assertRaises(RepositoryError):
            self.write("tree", {"sha": "b" * 40})
        with self.assertRaises(RepositoryError):
            self.write("commit", RepositoryError("network_error"))
        failed = self.job.steps.get(name=publication.ATTEMPT, sequence=61)
        self.assertEqual((failed.status, failed.error_category), ("failed", "publication_write_outcome_unknown"))
        with self.assertRaises(RepositoryError):
            self.write("commit", {"sha": "c" * 40})
        self.assertEqual(self.sent, [("/repos/example-org/site/git/trees", "tree"), ("/repos/example-org/site/git/trees", "commit")])

    def test_invalid_provider_receipts_leave_the_write_unconfirmed(self):
        with self.assertRaises(RepositoryError):
            self.write("tree", {"sha": "not-a-sha"})
        step = self.job.steps.get(name=publication.ATTEMPT)
        self.assertEqual((step.status, step.output["receipt"]), ("failed", None))

    def test_pull_request_receipt_must_be_this_open_draft_on_this_repository(self):
        value = {"number": 7, "draft": True, "state": "open", "head": {"ref": "seoops/review-1-abc", "sha": "a" * 40, "repo": {"id": 77}},
            "base": {"ref": "main", "sha": "b" * 40, "repo": {"id": 77}}}
        arguments = dict(repository_id=77, repository="example-org/site", branch="seoops/review-1-abc", base="main", commit="a" * 40,
            original="b" * 40)
        self.assertEqual(publication.pull_request(value, **arguments), {"number": 7, "url": "https://github.com/example-org/site/pull/7",
            "base_unchanged": True, "head_sha": "a" * 40, "draft": True})
        self.assertFalse(publication.pull_request({**value, "base": {**value["base"], "sha": "c" * 40}}, **arguments)["base_unchanged"])
        for bad in ({**value, "draft": False}, {**value, "state": "closed"}, {**value, "head": {**value["head"], "repo": {"id": 78}}},
                    {**value, "base": {**value["base"], "ref": "release"}}, {**value, "number": "7"}):
            with self.subTest(bad=str(bad)[:40]), self.assertRaises(RepositoryError):
                publication.pull_request(bad, **arguments)
