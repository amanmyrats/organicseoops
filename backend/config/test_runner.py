import unittest
from urllib.parse import urlsplit, urlunsplit

from django.conf import settings
from django.core.management.sql import emit_post_migrate_signal
from django.db import connections, transaction
from django.test import TransactionTestCase
from django.test import runner as django_runner
from django.test.runner import DiscoverRunner, ParallelTestSuite
from django.test.utils import override_settings


# Production-strength PBKDF2 costs ~0.4s per hashed password, and most tests
# create several users, so it dominated test time. Tests only need a working
# hasher; the defaults stay after MD5 so any stored PBKDF2 hash still verifies.
TEST_PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.MD5PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2SHA1PasswordHasher",
    "django.contrib.auth.hashers.Argon2PasswordHasher",
    "django.contrib.auth.hashers.BCryptSHA256PasswordHasher",
    "django.contrib.auth.hashers.ScryptPasswordHasher",
]

_django_fixture_teardown = TransactionTestCase._fixture_teardown


def _empty_tables_with_rows(self):
    """Django's flush end state (every table empty, post_migrate re-run) without its cost.

    Flush TRUNCATEs all ~190 tables after every TransactionTestCase test (~1.1 s each,
    ~1,750 such tests). Deleting only the tables that hold rows leaves the same state:
    every foreign key here is DEFERRABLE, so the order does not matter, and sequences are
    not reset either way (reset_sequences is handled by Django's own setup).
    """
    if self.available_apps is not None or self.serialized_rollback:
        return _django_fixture_teardown(self)
    for db_name in self._databases_names(include_mirrors=False):
        connection = connections[db_name]
        tables = sorted(connection.introspection.django_table_names(only_existing=True, include_views=False))
        if not tables:
            continue
        quote = connection.ops.quote_name
        with transaction.atomic(using=db_name), connection.cursor() as cursor:
            cursor.execute(" UNION ALL ".join(
                f"SELECT %s WHERE EXISTS (SELECT 1 FROM {quote(table)})" for table in tables), tables)
            filled = [row[0] for row in cursor.fetchall()]
            cursor.execute("SET CONSTRAINTS ALL DEFERRED")
            for table in filled:
                cursor.execute(f"DELETE FROM {quote(table)}")
        emit_post_migrate_signal(0, False, db_name)


def _init_isolated_worker(counter, *args, **kwargs):
    """Each parallel worker gets its own test database (Django) and its own Redis cache database.

    Clone databases reuse the same ids, and 130+ test modules call cache.clear() (Redis FLUSHDB),
    so a shared cache let one worker wipe or collide with another worker's locks and limits.
    """
    django_runner._init_worker(counter, *args, **kwargs)
    cache = settings.CACHES["default"]
    location = urlsplit(cache["LOCATION"])
    base = int(location.path.strip("/") or 0)
    worker_db = base + django_runner._worker_id
    if worker_db > 15:
        raise RuntimeError("Too many parallel test workers for separate Redis cache databases")
    override_settings(CACHES={**settings.CACHES, "default": {
        **cache, "LOCATION": urlunsplit(location._replace(path=f"/{worker_db}"))}}).enable()


class IsolatedParallelTestSuite(ParallelTestSuite):
    init_worker = _init_isolated_worker

    def __init__(self, subsuites, *args, **kwargs):
        # Django hands each worker a whole test class; a few classes hold 10+ slow tests, so one
        # worker ran them alone for ~20 min. No test class here has class-level setup, so each
        # test is its own unit of work (TestCase still wraps every test in its own transaction).
        super().__init__([unittest.TestSuite([test]) for suite in subsuites for test in suite], *args, **kwargs)


class FastHasherDiscoverRunner(DiscoverRunner):
    parallel_test_suite = IsolatedParallelTestSuite

    def setup_test_environment(self, **kwargs):
        super().setup_test_environment(**kwargs)
        self._fast_hashers = override_settings(PASSWORD_HASHERS=TEST_PASSWORD_HASHERS)
        self._fast_hashers.enable()
        TransactionTestCase._fixture_teardown = _empty_tables_with_rows

    def teardown_test_environment(self, **kwargs):
        TransactionTestCase._fixture_teardown = _django_fixture_teardown
        self._fast_hashers.disable()
        super().teardown_test_environment(**kwargs)
