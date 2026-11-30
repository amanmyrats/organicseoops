import hashlib
import unittest

from django.test.runner import partition_suite_by_case
from django.test.utils import iter_test_cases

from .test_runner import FastHasherDiscoverRunner


FULL_LABELS = ("accounts", "config", "tenancy", "jobs", "providers", "integrations")
MAX_SHARDS = 16


class ShardedDiscoverRunner(FastHasherDiscoverRunner):
    @classmethod
    def add_arguments(cls, parser):
        super().add_arguments(parser)
        parser.add_argument("--shard", type=int, required=True)
        parser.add_argument("--shards", type=int, default=2)

    def __init__(self, *args, shard=None, shards=2, **kwargs):
        super().__init__(*args, **kwargs)
        if (type(shards) is not int or not 1 <= shards <= MAX_SHARDS
                or type(shard) is not int or not 0 <= shard < shards):
            raise ValueError(f"Select backend check group 0 to {MAX_SHARDS - 1} of 1 to {MAX_SHARDS} groups")
        # --parallel is allowed (config.test_runner spreads single tests over the workers).
        if (self.pattern not in (None, "test*.py") or self.tags
                or self.exclude_tags or self.test_name_patterns):
            raise ValueError("Grouped checks require the complete suite")
        self.shard = shard
        self.shards = shards

    def build_suite(self, test_labels=None, **kwargs):
        if tuple(test_labels or ()) != FULL_LABELS:
            raise ValueError("Grouped checks require all six backend apps")
        cases = list(iter_test_cases(super().build_suite(test_labels, **kwargs)))
        if any(isinstance(case, unittest.loader._FailedTest) for case in cases):
            raise RuntimeError("Full backend test discovery failed")
        # Groups split by test id: no test class here has class-level setup, and a few classes
        # hold most of the slow tests.
        selected = [case for case in cases if int.from_bytes(hashlib.sha256(
            case.id().encode()).digest()[:8], "big") % self.shards == self.shard]
        if not selected:
            raise ValueError("Backend check group is empty")
        catalog = hashlib.sha256("\n".join(case.id() for case in cases).encode()).hexdigest()
        print(f"Backend group {self.shard}/{self.shards}: {len(selected)} of {len(cases)} tests; full catalog {catalog}")
        suite = unittest.TestSuite(selected)
        # Django wraps the whole suite for --parallel inside build_suite; flattening above dropped
        # that wrapper, so wrap the selected group again (as DiscoverRunner.build_suite does).
        if self.parallel > 1:
            subsuites = partition_suite_by_case(suite)
            self.parallel = min(self.parallel, len(subsuites))
            if self.parallel > 1:
                suite = self.parallel_test_suite(subsuites, self.parallel, self.failfast, self.debug_mode, self.buffer)
        return suite
