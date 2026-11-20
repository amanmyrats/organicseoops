"""Search Console query/page comparison between two equal windows of stored daily reports (C04.1a, `gsc-compare-v1`).

Reads only stored API daily top-row reports of one connection and dimension; nothing is fetched and CSV imports are
not compared. Every report holds the day's top rows only, so a key missing from a window `entered`/`left` the stored
top rows (unknown outside them), never `new`/`lost`, and the sums are lower bounds over the days the key was listed.
"""
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from django.core.exceptions import PermissionDenied
from django.views.decorators.http import require_GET

from jobs.snapshot_diff import METHOD as DIFF_METHOD, diff
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .models import IntegrationConnection, SearchAnalyticsPageSnapshot
from .oauth_views import _error, _project, _response

METHOD = "gsc-compare-v1"
WINDOWS = (7, 28)
DIMENSIONS = ("query", "page")
MAX_ROWS = 200
NOTES = ["top_rows_only_entered_left_not_new_lost", "sums_cover_days_in_top_rows_lower_bounds",
         "clicks_decide_improved_declined", "position_is_search_console_average", "observed_change_not_cause"]


def _position(value):
    if type(value) is not str:
        return None
    try:
        number = Decimal(value)
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() and number >= 1 else None


def _places(value):
    return str(value.quantize(Decimal("0.01"), ROUND_HALF_UP))


def aggregate(reports):
    """`(day, result)` daily reports of one window -> {key: clicks, impressions, impression-weighted position,
    days_in_top_rows}. Rows off the stored shape are skipped; a position is None without a usable weight."""
    totals = {}
    for day, result in reports:
        observations = result.get("observations") if type(result) is dict else None
        for row in observations if type(observations) is list else ():
            if (type(row) is not dict or type(row.get("key")) is not str or type(row.get("clicks")) is not int
                    or type(row.get("impressions")) is not int):
                continue
            entry = totals.setdefault(row["key"], {"clicks": 0, "impressions": 0, "weighted": Decimal(0),
                                                   "weight": 0, "days": set()})
            entry["clicks"] += row["clicks"]
            entry["impressions"] += row["impressions"]
            position = _position(row.get("position"))
            if position is not None and row["impressions"] > 0:
                entry["weighted"] += position * row["impressions"]
                entry["weight"] += row["impressions"]
            entry["days"].add(day)
    return {key: {"clicks": entry["clicks"], "impressions": entry["impressions"],
                  "position": _places(entry["weighted"] / entry["weight"]) if entry["weight"] else None,
                  "days_in_top_rows": len(entry["days"])} for key, entry in totals.items()}


def _change(before, after, field):
    if before is None or after is None or before[field] is None or after[field] is None:
        return None
    if field == "position":
        return _places(Decimal(after[field]) - Decimal(before[field]))
    return after[field] - before[field]


def compare_rows(previous, current, window):
    """Classified rows over every key (largest clicks on either side first) and the state counts."""
    rows, counts = diff(previous, current, metric="clicks", higher_is_better=True,
                        previous_complete=False, current_complete=False)
    served = [{"key": row["key"], "state": row["state"],
               "exact": all(side is not None and side["days_in_top_rows"] == window
                            for side in (row["previous"], row["current"])),
               "previous": row["previous"], "current": row["current"],
               "change": {field: _change(row["previous"], row["current"], field)
                          for field in ("clicks", "impressions", "position")}} for row in rows]
    served.sort(key=lambda row: (-max(side["clicks"] for side in (row["previous"], row["current"]) if side),
                                 -max(side["impressions"] for side in (row["previous"], row["current"]) if side),
                                 row["key"]))
    return served, counts


def _window(newest, start, end):
    return {"start": start.isoformat(), "end": end.isoformat(),
            "days_with_report": sum(1 for day in newest if start <= day <= end)}


def search_console_compare(*, project, user, connection, dimension, window):
    require_project_action(project=project, user=user, action=Action.VIEW_PROJECT)
    if connection.project_id != project.pk or connection.provider != "google_search_console":
        raise PermissionDenied
    body = {"project_id": project.pk, "connection_id": connection.pk, "property": connection.external_property_id,
            "method": METHOD, "diff_method": DIFF_METHOD, "dimension": dimension, "window_days": window,
            "timezone": connection.timezone, "source": "api_sync", "coverage": "top_rows_only",
            "metric": {"deciding": "clicks", "higher_is_better": True}, "comparable": False, "reason": None,
            "current": None, "previous": None, "counts": None, "rows": [], "rows_total": 0, "truncated": False,
            "max_rows": MAX_ROWS, "notes": NOTES}
    scope = SourceScope(project)
    body["scope"] = _scope(scope, dimension)
    if dimension == "query" and connection.external_property_id.startswith("sc-domain:"):
        return {**body, "reason": "query_rows_need_url_prefix_property"}
    snapshots = SearchAnalyticsPageSnapshot.objects.filter(project=project, connection=connection, dimension=dimension)
    newest = {}  # A re-sync or backfill can store a day again; only the newest job's pages are read.
    for day, job_id in snapshots.values_list("day", "job_id"):
        newest[day] = max(newest.get(day, job_id), job_id)
    # An empty provider answer is unknown, not a day without rows (as `search_console_performance._daily`).
    answered = set(snapshots.exclude(result__observations=[]).values_list("day", "job_id"))
    newest = {day: job_id for day, job_id in newest.items() if (day, job_id) in answered}
    if not newest:
        return {**body, "reason": "no_api_reports"}
    end = max(newest)
    start = end - timedelta(days=window - 1)
    prior_end = start - timedelta(days=1)
    prior_start = prior_end - timedelta(days=window - 1)
    body.update(current=_window(newest, start, end), previous=_window(newest, prior_start, prior_end))
    if body["current"]["days_with_report"] != window or body["previous"]["days_with_report"] != window:
        return {**body, "reason": "incomplete_window_coverage"}
    reports = {"current": [], "previous": []}
    for day, job_id, result in snapshots.filter(day__range=(prior_start, end)).order_by(
            "day", "start_row", "pk").values_list("day", "job_id", "result"):
        if newest.get(day) == job_id:
            if dimension == "page":
                # C06.2c: coverage above stays the stored reports'; only the page rows are scoped.
                observations = result.get("observations") if type(result) is dict else None
                result = {**result, "observations": [row for row in observations if type(row) is dict
                                                     and scope.keep(row.get("key"))]} \
                    if type(observations) is list else result
            reports["current" if day >= start else "previous"].append((day, result))
    rows, counts = compare_rows(aggregate(reports["previous"]), aggregate(reports["current"]), window)
    return {**body, "comparable": True, "counts": counts, "rows": rows[:MAX_ROWS], "rows_total": len(rows),
            "truncated": len(rows) > MAX_ROWS, "scope": _scope(scope, dimension)}


def _scope(scope, dimension):
    return scope.describe(applies_to=["rows"] if dimension == "page" else [],
                          property_wide=[] if dimension == "page" else ["rows"])


@require_GET
def project_search_performance_compare(request, organization_id, project_id, connection_id):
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
        return _response(search_console_compare(project=project, user=request.user, connection=connection,
                                                dimension=dimensions[0], window=int(days[0])))
    except PermissionDenied:
        return _error("Search performance is unavailable for this source.", 404)
