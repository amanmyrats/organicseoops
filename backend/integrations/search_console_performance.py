"""Read-only Search Console performance summary for one project source (D462).

Combines stored daily totals (API `date` snapshots, else CSV `Dates` rows) and the most recent single
top-rows report per dimension. Nothing is fetched; absent days stay unknown, never zero.
"""
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal

from django.core.exceptions import PermissionDenied
from django.views.decorators.http import require_GET

from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .models import ImportRun, IntegrationConnection, SearchAnalyticsPageSnapshot, SearchMetricObservation
from .oauth_views import _error, _project, _response

METHOD = "gsc-performance-summary-v1"
WINDOWS = (7, 28, 90)
TOP_ROWS = 10


def _ratio(numerator, denominator, places):
    if not denominator:
        return None
    return str((Decimal(numerator) / Decimal(denominator)).quantize(Decimal(1).scaleb(-places), ROUND_HALF_UP))


def _daily(project, connection):
    """Map day -> totals; an API snapshot (latest collected) wins over a CSV row for the same day."""
    days = {}
    for row in SearchMetricObservation.objects.filter(
        import_run__project=project, import_run__connection=connection,
        time_granularity=SearchMetricObservation.TimeGranularity.DAY,
        search_type=SearchMetricObservation.SearchType.WEB,
    ).exclude(clicks=None).exclude(impressions=None).order_by("date_start", "pk"):
        days[row.date_start] = {"clicks": row.clicks, "impressions": row.impressions,
            "position": row.position, "source": "csv_import"}
    for snapshot in SearchAnalyticsPageSnapshot.objects.filter(
        project=project, connection=connection, dimension="date",
    ).order_by("day", "collected_at", "pk"):
        rows = snapshot.result.get("observations") if type(snapshot.result) is dict else None
        if type(rows) is not list or len(rows) != 1 or type(rows[0]) is not dict:
            continue  # An empty provider answer is unknown, not a zero day.
        row = rows[0]
        if type(row.get("clicks")) is not int or type(row.get("impressions")) is not int:
            continue
        days[snapshot.day] = {"clicks": row["clicks"], "impressions": row["impressions"],
            "position": Decimal(row["position"]) if type(row.get("position")) is str else None, "source": "api_sync"}
    return days


def _totals(days, start, end):
    observed = [(day, value) for day, value in days.items() if start <= day <= end]
    clicks = sum(value["clicks"] for _day, value in observed)
    impressions = sum(value["impressions"] for _day, value in observed)
    weighted = [(value["position"], value["impressions"]) for _day, value in observed
                if value["position"] is not None and value["impressions"]]
    weight = sum(impressions for _position, impressions in weighted)
    position = None
    if weight:
        position = str((sum(position * impressions for position, impressions in weighted) / weight)
                       .quantize(Decimal("0.01"), ROUND_HALF_UP))
    return {"observed_days": len(observed), "clicks": clicks if observed else None,
            "impressions": impressions if observed else None, "ctr": _ratio(clicks, impressions, 6),
            "position": position}


def _top_rows(project, connection, dimension, scope=None):
    """Rows from the single most recent report for one dimension, never summed across reports. With a C06.2c
    `scope`, page rows outside the project scope are dropped before the top-rows cut."""
    keep = scope.keep if scope is not None else (lambda _url: True)
    snapshot = SearchAnalyticsPageSnapshot.objects.filter(
        project=project, connection=connection, dimension=dimension, start_row=0,
    ).order_by("-day", "-collected_at", "-pk").first()
    run = ImportRun.objects.filter(
        project=project, connection=connection, status=ImportRun.Status.SUCCEEDED,
        **{f"search_metrics__{dimension}__gt": ""},
    ).order_by("-date_end", "-pk").distinct().first()
    if snapshot and (run is None or snapshot.day >= run.date_end):
        rows = [row for row in snapshot.result.get("observations", []) if type(row) is dict and keep(row.get("key"))]
        rows.sort(key=lambda row: (-row.get("clicks", 0), -row.get("impressions", 0), str(row.get("key"))))
        return {"source": "api_sync", "start": snapshot.day.isoformat(), "end": snapshot.day.isoformat(),
                "rows": [{"key": row["key"], "clicks": row["clicks"], "impressions": row["impressions"],
                          "ctr": row.get("ctr"), "position": row.get("position")} for row in rows[:TOP_ROWS]]}
    if run:
        rows = SearchMetricObservation.objects.filter(import_run=run, **{f"{dimension}__gt": ""}).exclude(
            clicks=None).order_by("-clicks", "-impressions", "pk")
        # An import holds at most MAX_CSV_ROWS rows, so the scope filter reads them all before the cut.
        rows = ([row for row in rows if keep(getattr(row, dimension))][:TOP_ROWS]
                if scope is not None and scope.applied else rows[:TOP_ROWS])
        return {"source": "csv_import", "start": run.date_start.isoformat(), "end": run.date_end.isoformat(),
                "rows": [{"key": getattr(row, dimension), "clicks": row.clicks, "impressions": row.impressions,
                          "ctr": None if row.ctr is None else str(row.ctr),
                          "position": None if row.position is None else str(row.position)} for row in rows]}
    return None


def search_console_performance(*, project, user, connection, window):
    require_project_action(project=project, user=user, action=Action.VIEW_PROJECT)
    return performance_summary(project=project, connection=connection, window=window)


def performance_summary(*, project, connection, window):
    """The summary without the role check: the caller has already authorised `VIEW_PROJECT` on `project`
    (the endpoint above, or a report document, whose create action is the same `VIEW_PROJECT`)."""
    if connection.project_id != project.pk or connection.provider != "google_search_console":
        raise PermissionDenied
    days = _daily(project, connection)
    end = max(days) if days else None
    current = previous = None
    series = []
    if end:
        start = end - timedelta(days=window - 1)
        current = _totals(days, start, end)
        prior_end = start - timedelta(days=1)
        prior = _totals(days, prior_end - timedelta(days=window - 1), prior_end)
        # Compare only equally covered windows; otherwise the change is unknown.
        previous = prior if prior["observed_days"] == current["observed_days"] == window else None
        day = start
        while day <= end:
            value = days.get(day)
            series.append({"day": day.isoformat(), "clicks": value["clicks"] if value else None,
                           "impressions": value["impressions"] if value else None,
                           "source": value["source"] if value else None})
            day += timedelta(days=1)
    scope = SourceScope(project)
    top_pages = _top_rows(project, connection, "page", scope)
    return {
        "project_id": project.pk, "connection_id": connection.pk, "property": connection.external_property_id,
        "method": METHOD, "window_days": window, "end": end.isoformat() if end else None,
        "series": series, "current": current, "previous": previous,
        "top_queries": _top_rows(project, connection, "query"),
        "top_pages": top_pages,
        "coverage": "top_rows_only", "missing_days": "unknown",
        "scope": scope.describe(applies_to=["top_pages"], property_wide=["series", "current", "previous", "top_queries"]),
    }


@require_GET
def project_search_performance(request, organization_id, project_id, connection_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", 401)
    project = _project(request, organization_id, project_id)
    connection = IntegrationConnection.objects.filter(project=project, pk=connection_id).first() if project else None
    if connection is None:
        return _error("Source not found.", 404)
    values = request.GET.getlist("days") or ["28"]
    if set(request.GET) - {"days"} or len(values) != 1 or values[0] not in {str(days) for days in WINDOWS}:
        return _error("Choose a 7, 28 or 90 day window.", 400)
    try:
        return _response(search_console_performance(project=project, user=request.user,
                                                     connection=connection, window=int(values[0])))
    except PermissionDenied:
        return _error("Search performance is unavailable for this source.", 404)
