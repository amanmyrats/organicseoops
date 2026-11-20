"""Search Console position buckets and low-hanging fruit from stored daily reports (C09.1a, `gsc-opportunities-v1`).

Reads only stored API daily top-row reports of one connection and dimension (the window of `search_console_compare`);
nothing is fetched. Counts are "keys in the stored top rows", never all keywords, and a key absent from them is unknown.
Positions are impression-weighted over the days a key was listed and CTR is Σclicks / Σimpressions, never a mean of daily
values. Rows are candidates for human review, not proven business value.
"""
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal

from django.core.exceptions import PermissionDenied
from django.views.decorators.http import require_GET

from jobs.rank_metrics import BUCKETS, newest_job_per_day
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .models import IntegrationConnection, SearchAnalyticsPageSnapshot
from .oauth_views import _error, _project, _response
from .search_console_compare import DIMENSIONS, WINDOWS, _scope, aggregate, compare_rows

METHOD = "gsc-opportunities-v1"
EVIDENCE = "search_console_api_top_rows_candidate_not_proven_business_value"
# The CSV detector's thresholds (`opportunity_signals`): positions 4–20 inclusive with at least 100 impressions.
FRUIT_POSITION = (Decimal(4), Decimal(20))
FRUIT_MIN_IMPRESSIONS = 100
MAX_ROWS = 50
# CTR outliers (C09.1b): the project's own median per position bucket, never an outside table.
OUTLIER_MIN_PEERS = 5
OUTLIER_RATIO = Decimal("0.5")
# Content decay (C09.1c): clicks fell by at least a fifth between two equal complete windows while the key stayed listed.
DECAY_MIN_PREVIOUS_CLICKS = 20
DECAY_FALL_NUMERATOR, DECAY_FALL_DENOMINATOR = 1, 5
OVER_RANGE = "101+"
UNKNOWN = "unknown"
LABELS = [label for label, _low, _high in BUCKETS] + [OVER_RANGE, UNKNOWN]
FORMULA = {
    "position": "Σ(position_d × impressions_d) / Σ impressions_d over the days of the window whose stored daily report "
                "lists the key (newest sync job per day)",
    "ctr": "Σ clicks / Σ impressions over the same days, never a mean of daily CTRs",
    "position_buckets": "each key goes into the bucket holding its window position, where a bucket runs up to just "
                        "below the next one's first position (1-3 is below 4, 4-10 is 4 up to below 11, and so on; "
                        "101+ is 101 or more); a key without a usable position is counted as unknown",
    "low_hanging_fruit": "window position 4 to 20 inclusive and at least 100 impressions in the window, most impressions "
                         "first",
    "ctr_outliers": "keys with a usable position of 1 to below 101 and at least 100 impressions are grouped by position "
                    "bucket; the baseline of a bucket is the median of those keys' window CTRs (the mean of the two "
                    "middle values for an even count) and needs at least 5 such keys; a key is an outlier when its CTR "
                    "is below 0.5 × the baseline; clicks below baseline = baseline × impressions − clicks, largest first",
    "content_decay": "the window and the equal window right before it each need a stored daily report on every day; a "
                     "key is decayed when it is listed in the stored top rows of both windows, had at least 20 clicks "
                     "in the earlier one and its clicks fell by at least 20% (current ≤ 0.8 × earlier), largest clicks "
                     "lost first; a key listed only in the earlier window left the stored top rows and is counted "
                     "apart, never decayed to zero",
}
NOTES = ["ctr_baseline_is_the_projects_own_median_not_an_industry_table", "ctr_outliers_are_title_meta_candidates_not_proven",
         "decay_is_observed_change_not_cause", "left_top_rows_is_not_decay",
"top_rows_only_absent_is_unknown", "keys_in_stored_top_rows_not_all_keywords", "position_is_search_console_average",
         "window_position_not_current_rank", "candidates_not_proven_business_value"]


def _bucket(position):
    if position is None:
        return UNKNOWN
    value = Decimal(position)
    if value < 1:
        return UNKNOWN
    for label, _low, high in BUCKETS:
        # An average is fractional: 3.5 is in 1-3 because it is below 4, the next bucket's first position.
        if value < high + 1:
            return label
    return OVER_RANGE


def position_buckets(keys):
    """`{key: aggregate row}` -> one entry per label with keys, clicks and impressions (zero-filled, label order)."""
    buckets = {label: {"bucket": label, "keys": 0, "clicks": 0, "impressions": 0} for label in LABELS}
    for row in keys.values():
        entry = buckets[_bucket(row["position"])]
        entry["keys"] += 1
        entry["clicks"] += row["clicks"]
        entry["impressions"] += row["impressions"]
    return list(buckets.values())


def low_hanging_fruit(keys, window):
    """Keys at positions 4–20 with at least 100 impressions: (rows[:MAX_ROWS], total)."""
    found = []
    for key, row in keys.items():
        if row["position"] is None or row["impressions"] < FRUIT_MIN_IMPRESSIONS:
            continue
        position = Decimal(row["position"])
        if not FRUIT_POSITION[0] <= position <= FRUIT_POSITION[1]:
            continue
        ctr = (Decimal(row["clicks"]) / Decimal(row["impressions"])).quantize(Decimal("0.000001"), ROUND_HALF_UP)
        found.append({"key": key, "clicks": row["clicks"], "impressions": row["impressions"], "ctr": str(ctr),
                      "position": row["position"], "days_in_top_rows": row["days_in_top_rows"],
                      "exact": row["days_in_top_rows"] == window, "evidence": EVIDENCE})
    found.sort(key=lambda row: (-row["impressions"], -row["clicks"], row["key"]))
    return found[:MAX_ROWS], len(found)


def answered_newest_per_day(snapshots):
    """`{day: newest job id}` over the days whose newest stored report holds an answer. An empty provider answer is an
    unknown day, not a day without rows (as `search_console_compare`)."""
    newest = newest_job_per_day(snapshots.values_list("day", "job_id"))
    answered = set(snapshots.exclude(result__observations=[]).values_list("day", "job_id"))
    return {day: job_id for day, job_id in newest.items() if (day, job_id) in answered}


def window_reports(snapshots, newest, start, end, dimension, scope):
    """`[(day, result)]` of the newest job per day between start and end; page rows pass through `SourceScope`."""
    reports = []
    for day, job_id, result in snapshots.filter(day__range=(start, end)).order_by(
            "day", "start_row", "pk").values_list("day", "job_id", "result"):
        if newest.get(day) != job_id:
            continue
        if dimension == "page":
            observations = result.get("observations") if type(result) is dict else None
            result = {**result, "observations": [row for row in observations if type(row) is dict
                                                 and scope.keep(row.get("key"))]} if type(observations) is list else result
        reports.append((day, result))
    return reports


def _median(values):
    ordered = sorted(values)
    middle = len(ordered) // 2
    return ordered[middle] if len(ordered) % 2 else (ordered[middle - 1] + ordered[middle]) / 2


def ctr_outliers(keys, window):
    """`(rows[:MAX_ROWS], total, baselines)`: keys whose window CTR is below half the median CTR of the project's own
    eligible keys (position and at least 100 impressions) in the same position bucket. A bucket needs at least
    `OUTLIER_MIN_PEERS` eligible keys (the key itself included), else its baseline is `null` with a reason; nothing
    is compared with an outside table."""
    grouped = {}
    for key, row in keys.items():
        if row["position"] is None or row["impressions"] < FRUIT_MIN_IMPRESSIONS:
            continue
        label = _bucket(row["position"])
        if label in (UNKNOWN, OVER_RANGE):
            continue
        ctr = Decimal(row["clicks"]) / Decimal(row["impressions"])
        grouped.setdefault(label, []).append((key, row, ctr))
    baselines, found = [], []
    for label in LABELS[:-2]:
        peers = grouped.get(label, [])
        entry = {"bucket": label, "eligible_keys": len(peers), "median_ctr": None, "reason": None}
        baselines.append(entry)
        if len(peers) < OUTLIER_MIN_PEERS:
            entry["reason"] = "too_few_peers"
            continue
        median = _median([ctr for _key, _row, ctr in peers])
        entry["median_ctr"] = str(median.quantize(Decimal("0.000001"), ROUND_HALF_UP))
        if median == 0:
            entry["reason"] = "baseline_zero"
            continue
        for key, row, ctr in peers:
            if ctr >= median * OUTLIER_RATIO:
                continue
            missed = median * row["impressions"] - row["clicks"]
            found.append({"key": key, "bucket": label, "clicks": row["clicks"], "impressions": row["impressions"],
                          "ctr": str(ctr.quantize(Decimal("0.000001"), ROUND_HALF_UP)), "position": row["position"],
                          "baseline_ctr": entry["median_ctr"],
                          "ctr_vs_baseline": str((ctr / median).quantize(Decimal("0.0001"), ROUND_HALF_UP)),
                          "clicks_below_baseline": str(missed.quantize(Decimal("0.1"), ROUND_HALF_UP)),
                          "days_in_top_rows": row["days_in_top_rows"], "exact": row["days_in_top_rows"] == window,
                          "evidence": EVIDENCE, "_missed": missed})
    found.sort(key=lambda row: (-row["_missed"], -row["impressions"], row["key"]))
    for row in found:
        del row["_missed"]
    return found[:MAX_ROWS], len(found), baselines


def content_decay(previous_keys, keys, window):
    """`(rows[:MAX_ROWS], total, left_total)` over two equal windows' aggregates (`search_console_compare.compare_rows`).
    Only keys listed in the stored top rows of both windows can decay; a key that left them is counted apart (unknown
    outside the stored rows, never decayed to zero), as is a key that entered them."""
    compared, _counts = compare_rows(previous_keys, keys, window)
    found, left = [], 0
    for row in compared:
        before, after = row["previous"], row["current"]
        if row["state"] == "left" and before["clicks"] >= DECAY_MIN_PREVIOUS_CLICKS:
            left += 1
        if (row["state"] != "declined" or before["clicks"] < DECAY_MIN_PREVIOUS_CLICKS
                or after["clicks"] * DECAY_FALL_DENOMINATOR > before["clicks"] * (DECAY_FALL_DENOMINATOR - DECAY_FALL_NUMERATOR)):
            continue
        lost = before["clicks"] - after["clicks"]
        found.append({"key": row["key"], "previous": before, "current": after, "exact": row["exact"],
                      "clicks_lost": lost, "clicks_change_pct": str((Decimal(-lost) * 100 / before["clicks"]).quantize(
                          Decimal("0.1"), ROUND_HALF_UP)),
                      "change": row["change"], "evidence": EVIDENCE})
    found.sort(key=lambda row: (-row["clicks_lost"], row["key"]))
    return found[:MAX_ROWS], len(found), left


def _decay(snapshots, newest, start, scope, dimension, window, keys):
    prior_end = start - timedelta(days=1)
    prior_start = prior_end - timedelta(days=window - 1)
    previous = {"start": prior_start.isoformat(), "end": prior_end.isoformat(),
                "days_with_report": sum(1 for day in newest if prior_start <= day <= prior_end)}
    body = {"available": False, "reason": None, "previous": previous, "rows": [], "total": 0, "truncated": False,
            "left_total": 0}
    if previous["days_with_report"] != window:
        return {**body, "reason": "incomplete_previous_window_coverage"}
    previous_keys = aggregate(window_reports(snapshots, newest, prior_start, prior_end, dimension, scope))
    rows, total, left = content_decay(previous_keys, keys, window)
    return {**body, "available": True, "rows": rows, "total": total, "truncated": total > len(rows), "left_total": left}


def search_console_opportunities(*, project, user, connection, dimension, window):
    require_project_action(project=project, user=user, action=Action.VIEW_PROJECT)
    if connection.project_id != project.pk or connection.provider != "google_search_console":
        raise PermissionDenied
    scope = SourceScope(project)
    body = {"project_id": project.pk, "connection_id": connection.pk, "property": connection.external_property_id,
            "method": METHOD, "dimension": dimension, "window_days": window, "timezone": connection.timezone,
            "source": "api_sync", "coverage": "top_rows_only", "available": False, "reason": None,
            "first_day": None, "last_day": None, "days_with_report": 0, "keys_in_top_rows": None,
            "position_buckets": [], "low_hanging_fruit": [], "low_hanging_fruit_total": 0,
            "truncated": False, "max_rows": MAX_ROWS,
            "ctr_baselines": [], "ctr_outliers": [], "ctr_outliers_total": 0, "ctr_outliers_truncated": False,
            "content_decay": None,
            "thresholds": {"position_inclusive": [4, 20], "min_impressions": FRUIT_MIN_IMPRESSIONS,
                           "outlier_min_peers": OUTLIER_MIN_PEERS, "outlier_ctr_below_baseline_ratio": str(OUTLIER_RATIO),
                           "decay_min_previous_clicks": DECAY_MIN_PREVIOUS_CLICKS,
                           "decay_clicks_fall_ratio": str(Decimal(DECAY_FALL_NUMERATOR) / DECAY_FALL_DENOMINATOR)},
            "formula": FORMULA, "notes": NOTES, "scope": _scope(scope, dimension)}
    if dimension == "query" and connection.external_property_id.startswith("sc-domain:"):
        return {**body, "reason": "query_rows_need_url_prefix_property"}
    snapshots = SearchAnalyticsPageSnapshot.objects.filter(project=project, connection=connection, dimension=dimension)
    newest = answered_newest_per_day(snapshots)
    if not newest:
        return {**body, "reason": "no_api_reports"}
    end = max(newest)
    start = end - timedelta(days=window - 1)
    covered = sum(1 for day in newest if start <= day <= end)
    body.update(first_day=start.isoformat(), last_day=end.isoformat(), days_with_report=covered)
    if covered != window:
        return {**body, "reason": "incomplete_window_coverage"}
    keys = aggregate(window_reports(snapshots, newest, start, end, dimension, scope))
    fruit, total = low_hanging_fruit(keys, window)
    outliers, outlier_total, baselines = ctr_outliers(keys, window)
    return {**body, "available": True, "keys_in_top_rows": len(keys), "position_buckets": position_buckets(keys),
            "low_hanging_fruit": fruit, "low_hanging_fruit_total": total, "truncated": total > len(fruit),
            "ctr_baselines": baselines, "ctr_outliers": outliers, "ctr_outliers_total": outlier_total,
            "ctr_outliers_truncated": outlier_total > len(outliers),
            "content_decay": _decay(snapshots, newest, start, scope, dimension, window, keys)}


@require_GET
def project_search_performance_opportunities(request, organization_id, project_id, connection_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", 401)
    project = _project(request, organization_id, project_id)
    connection = IntegrationConnection.objects.filter(project=project, pk=connection_id).first() if project else None
    if connection is None:
        return _error("Source not found.", 404)
    dimensions, days = request.GET.getlist("dimension") or ["query"], request.GET.getlist("days") or ["28"]
    if (set(request.GET) - {"dimension", "days"} or len(dimensions) != 1 or len(days) != 1
            or dimensions[0] not in DIMENSIONS or days[0] not in {str(value) for value in WINDOWS}):
        return _error("Choose the query or page dimension and a 7 or 28 day window.", 400)
    try:
        return _response(search_console_opportunities(project=project, user=request.user, connection=connection,
                                                      dimension=dimensions[0], window=int(days[0])))
    except PermissionDenied:
        return _error("Search performance is unavailable for this source.", 404)
