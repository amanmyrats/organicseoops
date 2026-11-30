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


_FILLED = "organicseoops_filled_tables"
# Per test database: the rows post_migrate seeds (content types, permissions…) as table -> checksum,
# or None when the seeded tables point at tables a cleanup empties (then every cleanup is complete).
_clean_seed = {}
_tables = {}


def _checksums(cursor, quote, tables):
    if not tables:
        return {}
    cursor.execute(" UNION ALL ".join(
        f"SELECT %s, md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM {quote(table)} t"
        for table in tables), list(tables))
    return dict(cursor.fetchall())


def _empty_tables_with_rows(self):
    """Django's flush end state (every table empty, post_migrate re-run) without its cost.

    Flush TRUNCATEs all ~190 tables after every TransactionTestCase test (~1.1 s each).
    This deletes only the tables that hold rows (every foreign key here is DEFERRABLE, so
    order does not matter; sequences are not reset either way). The rows post_migrate seeds
    are kept when their checksum shows the test left them exactly as seeded, so post_migrate
    only re-runs after a test changed them. As a superuser (local and CI test databases) the
    deletes skip foreign-key triggers: every non-seeded table with rows is emptied and seeded
    tables never reference them, so there is nothing to check.
    """
    if self.available_apps is not None or self.serialized_rollback:
        return _django_fixture_teardown(self)
    for db_name in self._databases_names(include_mirrors=False):
        connection = connections[db_name]
        seed_key = (db_name, connection.settings_dict["NAME"])
        if seed_key not in _tables:
            _tables[seed_key] = sorted(connection.introspection.django_table_names(only_existing=True, include_views=False))
        tables = _tables[seed_key]
        if not tables:
            continue
        quote = connection.ops.quote_name
        seed = _clean_seed.get(seed_key)
        with transaction.atomic(using=db_name), connection.cursor() as cursor:
            filled = _filled_tables(cursor, quote, tables)
            reseed = seed is None or not set(seed) <= set(filled) or _checksums(cursor, quote, sorted(seed)) != seed
            cursor.execute("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
            if not reseed and cursor.fetchone()[0]:
                cursor.execute("SET LOCAL session_replication_role = replica")
            else:
                cursor.execute("SET CONSTRAINTS ALL DEFERRED")
            for table in filled if reseed else [table for table in filled if table not in seed]:
                cursor.execute(f"DELETE FROM {quote(table)}")
        if not reseed:
            continue
        emit_post_migrate_signal(0, False, db_name)
        with connection.cursor() as cursor:
            seeded = _filled_tables(cursor, quote, tables)
            # Seeded rows may only reference seeded rows, or keeping them while emptying the
            # rest (and skipping triggers) could leave a dangling reference.
            cursor.execute("""
                SELECT 1 FROM pg_constraint
                WHERE contype = 'f' AND conrelid::regclass::text = ANY(%s)
                  AND NOT confrelid::regclass::text = ANY(%s) LIMIT 1""", [seeded, seeded])
            _clean_seed[seed_key] = None if cursor.fetchone() else _checksums(cursor, quote, seeded)


def _filled_tables(cursor, quote, tables):
    # The 186-table probe takes ~85 ms to plan and ~3 ms to run: plan it once per session.
    cursor.execute("SELECT 1 FROM pg_prepared_statements WHERE name = %s", [_FILLED])
    if cursor.fetchone() is None:
        cursor.execute(f"PREPARE {_FILLED} AS " + " UNION ALL ".join(
            "SELECT '%s'::text WHERE EXISTS (SELECT 1 FROM %s)" % (table.replace("'", "''"), quote(table))
            for table in tables))
    cursor.execute(f"EXECUTE {_FILLED}")
    return [row[0] for row in cursor.fetchall()]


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
