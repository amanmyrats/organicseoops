"""C09.2b: a review candidate from one stored Search Console API opportunity row (`gsc-opportunities-v1`, page dimension).

The row is recomputed from the stored daily top-row reports at record time; nothing the caller sends other than the kind,
the page URL and the window is used as evidence. The Finding is anchored to the newest stored page report of the window's
last day (`source_api_page`). It is a title/meta review candidate: it never proves a cause, a ranking loss or business
value, and recording it approves nothing.
"""
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from integrations.models import IntegrationConnection, SearchAnalyticsPageSnapshot
from integrations.search_console_compare import WINDOWS
from integrations.search_console_opportunities import (EVIDENCE, METHOD as READ_METHOD, answered_newest_per_day,
                                                       search_console_opportunities)
from integrations.services import require_connection_capability
from tenancy.models import Organization, Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action
from .findings import _store_snapshot_candidate
from .models import JobStatus

METHOD = "gsc-api-opportunity-row-v1"
KINDS = {
    "low_hanging_fruit": ("gsc_api_low_hanging_fruit_page", "low_hanging_fruit"),
    "ctr_outlier": ("gsc_api_ctr_below_own_median_page", "ctr_outliers"),
    "content_decay": ("gsc_api_clicks_decay_page", None),
}
MAX_SUBJECT = 1024
_SIDE_FIELDS = ("clicks", "impressions", "position", "days_in_top_rows")
_ROW_FIELDS = {
    "low_hanging_fruit": ("clicks", "impressions", "ctr", "position", "days_in_top_rows", "exact"),
    "ctr_outlier": ("bucket", "clicks", "impressions", "ctr", "position", "baseline_ctr", "ctr_vs_baseline",
                    "clicks_below_baseline", "days_in_top_rows", "exact"),
    "content_decay": ("clicks_lost", "clicks_change_pct", "exact"),
}


def _row(body, kind, key):
    """The served opportunity row for `key` of this kind, or None. Rows are the capped lists the read model serves."""
    if kind == "content_decay":
        decay = body.get("content_decay") or {}
        rows = decay.get("rows", []) if decay.get("available") else []
    else:
        rows = body[KINDS[kind][1]]
    return next((row for row in rows if row["key"] == key), None)


def _evidence(kind, row, body, connection, snapshot):
    evidence = {"kind": kind, "window_days": body["window_days"], "first_day": body["first_day"],
                "last_day": body["last_day"], "days_with_report": body["days_with_report"],
                "property": connection.external_property_id, "connection_id": connection.pk,
                "snapshot_id": snapshot.pk, "read_method": READ_METHOD, "coverage": "search_console_api_top_rows_only",
                "evidence_label": EVIDENCE,
                "interpretation": "title_meta_review_candidate_not_proven_cause_or_value"}
    evidence.update({field: row[field] for field in _ROW_FIELDS[kind]})
    if kind == "content_decay":
        evidence["previous"] = {field: row["previous"][field] for field in _SIDE_FIELDS}
        evidence["current"] = {field: row["current"][field] for field in _SIDE_FIELDS}
        evidence["previous_window"] = {"start": body["content_decay"]["previous"]["start"],
                                       "end": body["content_decay"]["previous"]["end"]}
    return evidence


def record_gsc_opportunity_finding(*, project, actor, connection_id, kind, key, window):
    if type(kind) is not str or kind not in KINDS or window not in WINDOWS or type(window) is not int:
        raise ValidationError("Choose an opportunity kind and a 7 or 28 day window.")
    if type(key) is not str or not key or len(key) > MAX_SUBJECT:
        raise ValidationError("Choose a stored page URL.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        connection = IntegrationConnection.objects.filter(pk=connection_id, project=project,
                                                          provider="google_search_console").first()
        if connection is None:
            raise PermissionDenied
        require_connection_capability(connection, "page_metrics", dimensions=["page"])
        body = search_console_opportunities(project=project, user=actor, connection=connection, dimension="page",
                                            window=window)
        if not body["available"]:
            raise ValidationError("Sync every day of the window first.")
        row = _row(body, kind, key)
        if row is None or not SourceScope(project).keep(key):
            raise ValidationError("This page is not a current opportunity row.")
        snapshots = SearchAnalyticsPageSnapshot.objects.filter(project=project, connection=connection, dimension="page")
        newest = answered_newest_per_day(snapshots)
        last_day = max(newest)
        source = snapshots.filter(day=last_day, job_id=newest[last_day]).order_by("start_row", "pk").first()
        if source is None or last_day.isoformat() != body["last_day"]:
            raise ValidationError("Stored reports changed; reload the opportunities.")
        evidence = _evidence(kind, row, body, connection, source)
        return _store_snapshot_candidate(
            project=project, actor=actor, source=source, field="source_api_page", method=METHOD,
            detector=KINDS[kind][0], subject=key, evidence=evidence,
            variant=f"{kind}:{window}d:{body['first_day']}..{body['last_day']}")


def gsc_finding_current(*, project, finding):
    """Current while the stored report and its sync job still stand, the source stays an active page-capable connection
    of the same property and the page is still inside the project's source scope. The numbers are a frozen observation."""
    source = finding.source_api_page
    if source is None or finding.method_version != METHOD or source.dimension != "page":
        return False
    evidence = finding.evidence
    if (source.project_id != project.pk or source.job.status != JobStatus.SUCCEEDED
            or evidence.get("snapshot_id") != source.pk or evidence.get("property") != source.external_property_id
            or evidence.get("connection_id") != source.connection_id or evidence.get("kind") not in KINDS
            or KINDS[evidence["kind"]][0] != finding.detector):
        return False
    try:
        connection = require_connection_capability(source.connection, "page_metrics", dimensions=["page"])
    except ValidationError:
        return False
    return (connection.project_id == project.pk and connection.external_property_id == source.external_property_id
            and SourceScope(project).keep(finding.subject))
