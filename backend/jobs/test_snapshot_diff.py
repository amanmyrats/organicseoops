from django.test import SimpleTestCase

from .snapshot_diff import ABSENT, STATES, classify, diff


class SnapshotDiffTests(SimpleTestCase):
    def test_absence_is_new_or_lost_only_where_that_side_had_complete_coverage(self):
        self.assertEqual(classify(ABSENT, 3, higher_is_better=True), "new")
        self.assertEqual(classify(3, ABSENT, higher_is_better=True), "lost")
        self.assertEqual(classify(ABSENT, 3, higher_is_better=True, before_complete=False), "entered")
        self.assertEqual(classify(3, ABSENT, higher_is_better=True, after_complete=False), "left")
        # Only the side lacking the item matters.
        self.assertEqual(classify(ABSENT, 3, higher_is_better=True, after_complete=False), "new")
        self.assertIsNone(classify(ABSENT, ABSENT, higher_is_better=True))

    def test_direction_decides_improved_and_declined_and_a_missing_metric_is_not_comparable(self):
        self.assertEqual(classify(2, 5, higher_is_better=True), "improved")
        self.assertEqual(classify(5, 2, higher_is_better=True), "declined")
        self.assertEqual(classify(5, 2, higher_is_better=False), "improved")  # e.g. a position
        self.assertEqual(classify(4, 4, higher_is_better=True), "unchanged")
        self.assertEqual(classify(None, 4, higher_is_better=True), "not_comparable")
        self.assertEqual(classify(4, None, higher_is_better=False), "not_comparable")

    def test_diff_counts_every_state_and_reads_no_baseline_never_new(self):
        rows, counts = diff(None, {"b": {"v": 1}, "a": {"v": 2}}, metric="v", higher_is_better=True)
        self.assertEqual([(row["key"], row["state"]) for row in rows], [("a", "no_baseline"), ("b", "no_baseline")])
        self.assertEqual((counts["no_baseline"], counts["new"]), (2, 0))
        self.assertEqual(set(counts), set(STATES))
        previous = {"kept": {"v": 1}, "gone": {"v": 1}, "down": {"v": 5}, "blank": {"v": None}}
        current = {"kept": {"v": 1}, "added": {"v": 2}, "down": {"v": 3}, "blank": {"v": 7}}
        rows, counts = diff(previous, current, metric="v", higher_is_better=True, previous_complete=False)
        self.assertEqual({row["key"]: row["state"] for row in rows},
                         {"added": "entered", "blank": "not_comparable", "down": "declined", "gone": "lost",
                          "kept": "unchanged"})
        self.assertEqual(rows[0], {"key": "added", "state": "entered", "previous": None, "current": {"v": 2}})
        self.assertEqual(sum(counts.values()), 5)
