"""Shared new/lost/improved/declined classification between two stored snapshots (C04.1, `snapshot-diff-v1`).

Pure functions over two keyed maps. An item missing from one side is `new`/`lost` only when that side had complete
coverage (it could have contained the item); otherwise it `entered`/`left` the stored coverage, which says nothing
about the item outside it (never lost, never zero). Without a previous snapshot every row is `no_baseline`.
"""

METHOD = "snapshot-diff-v1"
STATES = ("new", "lost", "entered", "left", "improved", "declined", "unchanged", "not_comparable", "no_baseline")
ABSENT = object()


def classify(before, after, *, higher_is_better, before_complete=True, after_complete=True):
    """`before`/`after` are the deciding metric, `ABSENT` when the item is not in that snapshot, or None when it is
    present without the metric. Any change of the metric counts (no threshold)."""
    if before is ABSENT and after is ABSENT:
        return None
    if before is ABSENT:
        return "new" if before_complete else "entered"
    if after is ABSENT:
        return "lost" if after_complete else "left"
    if before is None or after is None:
        return "not_comparable"
    if after == before:
        return "unchanged"
    return "improved" if (after > before) == higher_is_better else "declined"


def diff(previous, current, *, metric, higher_is_better, previous_complete=True, current_complete=True):
    """`previous` (None = no baseline) and `current` map key -> row dict; `metric` names the deciding field.
    Returns (rows, counts): rows `{key, state, previous, current}` in key order, counts for every state."""
    counts = dict.fromkeys(STATES, 0)
    rows = []
    if previous is None:
        for key in sorted(current):
            counts["no_baseline"] += 1
            rows.append({"key": key, "state": "no_baseline", "previous": None, "current": current[key]})
        return rows, counts
    for key in sorted(set(previous) | set(current)):
        before, after = previous.get(key), current.get(key)
        state = classify(ABSENT if before is None else before.get(metric),
                         ABSENT if after is None else after.get(metric), higher_is_better=higher_is_better,
                         before_complete=previous_complete, after_complete=current_complete)
        counts[state] += 1
        rows.append({"key": key, "state": state, "previous": before, "current": after})
    return rows, counts
