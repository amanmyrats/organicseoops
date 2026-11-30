from collections import Counter
import io
import unittest
from unittest.mock import patch

from django.test import SimpleTestCase
from django.test.runner import DiscoverRunner
from django.test.utils import iter_test_cases

from .sharded_test_runner import FULL_LABELS, MAX_SHARDS, ShardedDiscoverRunner


class ShardedRunnerTests(SimpleTestCase):
    def cases(self):
        return [type("Fixture", (unittest.TestCase,), {
            "__module__": f"fixture.module{index}", "runTest": lambda self: None})()
            for index in range(8)]

    def group(self, cases, shard, shards=2):
        with patch.object(DiscoverRunner, "build_suite", return_value=unittest.TestSuite(cases)), \
                patch("sys.stdout", new_callable=io.StringIO):
            return list(iter_test_cases(ShardedDiscoverRunner(shard=shard, shards=shards).build_suite(FULL_LABELS)))

    def test_parallel_group_is_run_by_the_parallel_suite(self):
        cases = self.cases()
        expected = self.group(cases, 0)
        runner = ShardedDiscoverRunner(shard=0, shards=2, parallel=2)
        with patch.object(DiscoverRunner, "build_suite", return_value=unittest.TestSuite(cases)), \
                patch("sys.stdout", new_callable=io.StringIO):
            suite = runner.build_suite(FULL_LABELS)
        self.assertIsInstance(suite, runner.parallel_test_suite)
        self.assertEqual(runner.parallel, 2)
        self.assertEqual([case.id() for case in iter_test_cases(suite)], [case.id() for case in expected])
        self.assertTrue(all(len(list(subsuite)) == 1 for subsuite in suite.subsuites))

    def test_groups_preserve_order_duplicates_and_complete_discovery(self):
        cases = self.cases()
        cases.append(cases[0])
        cases.append(type(cases[1])())
        for shards in (1, 2, 3):
            with self.subTest(shards=shards):
                groups = [self.group(cases, shard, shards) for shard in range(shards)]
                ids = [Counter(case.id() for case in group) for group in groups]
                for index, one in enumerate(ids):
                    for other in ids[index + 1:]:
                        self.assertFalse(one.keys() & other.keys())
                self.assertEqual(sum(ids, Counter()), Counter(case.id() for case in cases))
                for group in groups:
                    names = {case.id() for case in group}
                    self.assertEqual(group, [case for case in cases if case.id() in names])
                self.assertEqual(self.group(cases, 0, shards), groups[0])

    def test_invalid_group_partial_scope_and_suite_filters_deny(self):
        self.assertEqual(ShardedDiscoverRunner(shard=0, pattern="test*.py").pattern, "test*.py")
        self.assertEqual(ShardedDiscoverRunner(shard=3, shards=4, parallel=2).parallel, 2)
        for shard in (None, True, -1, 2, "0"):
            with self.subTest(shard=shard), self.assertRaises(ValueError):
                ShardedDiscoverRunner(shard=shard)
        for shard, shards in ((0, 0), (0, MAX_SHARDS + 1), (0, True), (0, "2"), (4, 4)):
            with self.subTest(shard=shard, shards=shards), self.assertRaises(ValueError):
                ShardedDiscoverRunner(shard=shard, shards=shards)
        for options in ({"pattern": "test_subset.py"}, {"tags": ["fast"]}, {"exclude_tags": ["slow"]},
                        {"test_name_patterns": ["*healthy*"]}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                ShardedDiscoverRunner(shard=0, **options)
        with patch.object(DiscoverRunner, "build_suite") as discover, self.assertRaises(ValueError):
            ShardedDiscoverRunner(shard=0).build_suite(("jobs",))
        discover.assert_not_called()

    def test_empty_group_and_import_failure_deny_before_execution(self):
        with self.assertRaises(ValueError):
            self.group([], 0)
        loader = unittest.TestLoader()
        failed = list(iter_test_cases(loader.loadTestsFromName("nonexistent_backend_fixture_module")))
        for shard in (0, 1):
            with self.subTest(shard=shard), self.assertRaises(RuntimeError):
                self.group(self.cases() + failed, shard)

    def test_both_groups_execute_every_selected_case(self):
        for shard in (0, 1):
            group = self.group(self.cases(), shard)
            result = unittest.TestResult()
            unittest.TestSuite(group).run(result)
            self.assertTrue(result.wasSuccessful())
            self.assertEqual(result.testsRun, len(group))

    def test_local_and_grouped_checks_use_the_fast_test_hasher(self):
        from django.conf import settings
        from django.contrib.auth.hashers import get_hasher

        from .test_runner import FastHasherDiscoverRunner
        self.assertEqual(settings.TEST_RUNNER, "config.test_runner.FastHasherDiscoverRunner")
        self.assertTrue(issubclass(ShardedDiscoverRunner, FastHasherDiscoverRunner))
        self.assertEqual(get_hasher().algorithm, "md5")
