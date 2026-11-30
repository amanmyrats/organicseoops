from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase

from config.read_scope import boundary, reuse, scoped


class ReadScopeTests(TestCase):
    def setUp(self):
        self.calls = 0

    def read(self, key="binding"):
        def compute():
            self.calls += 1
            return {"value": [self.calls]}
        return reuse(("fixture", key), compute)

    def sql(self, statement):
        with connection.cursor() as cursor:
            cursor.execute(statement)

    def write(self):
        self.sql(f"UPDATE {get_user_model()._meta.db_table} SET is_active = is_active WHERE false")

    def test_outside_a_scope_nothing_is_reused(self):
        self.assertEqual([self.read(), self.read()], [{"value": [1]}, {"value": [2]}])

    def test_scope_reuses_copies_until_a_write_and_ends_with_the_call(self):
        @scoped
        def call():
            first = self.read()
            first["value"].append("changed by caller")
            self.sql("SELECT 1")
            second = self.read()
            self.write()
            return first, second, self.read(), self.read("other")

        first, second, after_write, other = call()
        self.assertEqual(second, {"value": [1]})
        self.assertEqual(after_write, {"value": [2]})
        self.assertEqual(other, {"value": [3]})
        self.assertEqual(self.read(), {"value": [4]})

    def test_boundary_clears_before_and_after_and_caches_nothing_inside(self):
        @boundary
        def fetch():
            return self.read(), self.read()

        @scoped
        def call():
            self.read()
            inside = fetch()
            return inside, self.read(), self.read()

        inside, after, again = call()
        self.assertEqual(inside, ({"value": [2]}, {"value": [3]}))
        self.assertEqual((after, again), ({"value": [4]}, {"value": [4]}))

    def test_value_computed_across_a_write_is_not_stored(self):
        def compute_with_write():
            self.calls += 1
            self.write()
            return self.calls

        @scoped
        def call():
            return reuse(("fixture", "racy"), compute_with_write), reuse(("fixture", "racy"), compute_with_write)

        self.assertEqual(call(), (1, 2))

    def test_errors_are_not_cached_and_a_failing_nested_call_clears_the_scope(self):
        @scoped
        def failing():
            self.read()
            raise RuntimeError("fixture")

        def broken():
            self.calls += 1
            raise ValueError("fixture")

        @scoped
        def call():
            self.read()
            with self.assertRaises(RuntimeError):
                failing()
            reread = self.read()
            for _ in range(2):
                with self.assertRaises(ValueError):
                    reuse(("fixture", "broken"), broken)
            return reread

        self.assertEqual(call(), {"value": [2]})
        self.assertEqual(self.calls, 4)
