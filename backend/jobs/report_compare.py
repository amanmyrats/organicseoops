"""CI-10 C10.2a report compare-to period (`project-report-compare-v1`): a report widget may name an earlier stored
source of the same kind; the document then freezes a `comparison` block beside that widget.

Counts only, built by the existing compare readers (`site_health.compare_health`, `backlink_compare.
backlink_sample_compare`); no URL lists, no model, no provider call and no AI. Only kinds whose source is one dated
snapshot take a compare source. `search_console_summary` and `rank_overview` already carry their own previous
window or period, and AI visibility prompt sets are not like-for-like across sets, so a compare source is refused
for them. The compare source must be an earlier stored source of this project (a smaller id than the widget's)."""
from django.core.exceptions import PermissionDenied, ValidationError

from .report_widgets import SOURCE_ID_KEYS, WIDGET_KEYS

COMPARE_METHOD = "project-report-compare-v1"
COMPARISON_KEYS = {"method", "previous_as_of", "previous_source", "evidence_label", "data", "limitations"}
COMPARED_KEYS = WIDGET_KEYS | {"comparison"}  # a stored widget with a comparison block
MAX_COMPARE_ROWS = 10

SITE_HEALTH_COMPARE_LIMITATIONS = (
    "Both crawls are read under the project's suppressions at build time, so the earlier score can differ from the "
    "score shown when that crawl was new.",
    "Per issue type, new/fixed/persisting are stored affected URLs; a URL the later crawl did not evaluate is "
    "counted as not re-evaluated, never fixed. A check that did not run in one crawl is not comparable.",
    "Stored URL lists are capped, so a type marked inexact has lower-bound counts.",
    f"At most {MAX_COMPARE_ROWS} issue types are listed; the total says how many changed.",
)
BACKLINK_COMPARE_LIMITATIONS = (
    "Both sides are stored 20-record provider index samples of the same target; entered/left means a referring page "
    "or host entered or left the sample, never that a link was gained or lost.",
    "Counts only: no page URLs, hosts or anchors are frozen. Provider totals are provider estimates.",
)


def _site_health(project, current_id, previous_id):
    from .models import SiteHealthSnapshot
    from .site_health import active_suppressions, compare_health

    snapshots = SiteHealthSnapshot.objects.select_related("crawl_run").filter(project=project)
    current, previous = snapshots.filter(pk=current_id).first(), snapshots.filter(pk=previous_id).first()
    if current is None or previous is None:
        raise PermissionDenied
    result = compare_health(previous, current, active_suppressions(project))  # ValidationError: not comparable
    rows = [{key: row.get(key) for key in ("issue_type", "area", "severity", "state", "reason", "exact",
                                           "base_affected", "target_affected", "new", "fixed", "not_reevaluated",
                                           "persisting")}
            for row in result["issue_types"]]
    base = result["base"]
    as_of = base["crawl_completed_at"] or base["created_at"]
    return {"method": COMPARE_METHOD + "/site_health/" + result["method_version"],
            "previous_as_of": as_of[:10] if as_of else None,
            "previous_source": {"site_health_snapshot_id": previous.pk, "crawl_run_id": previous.crawl_run_id},
            "evidence_label": "crawl_stored_facts_two_crawl_compare_not_ranking_proof",
            "data": {"previous_score": base["score"], "previous_band": base["band"],
                     "previous_stored_score": base["stored_score"], "previous_score_exact": base["score_exact"],
                     "previous_coverage_state": base["coverage_state"], "score_change": result["score_change"],
                     "totals": result["totals"], "exact": result["exact"],
                     "issue_types": rows[:MAX_COMPARE_ROWS], "issue_types_total": len(rows)},
            "limitations": list(SITE_HEALTH_COMPARE_LIMITATIONS)}


def _backlink_sample(project, current_id, previous_id):
    from tenancy.project_scope import SourceScope
    from .backlink_compare import _sample, _target, backlink_sample_compare
    from .backlink_index import HANDLER, scoped_sample
    from .models import JobRun, JobStatus

    jobs = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                  status=JobStatus.SUCCEEDED, cancellation__isnull=True)
            .select_related("project__organization", "actor"))
    current, previous = jobs.filter(pk=current_id).first(), jobs.filter(pk=previous_id).first()
    current_output = _sample(current) if current is not None else None
    previous_output = _sample(previous) if previous is not None else None
    if current_output is None or previous_output is None:
        raise PermissionDenied
    if _target(previous) != _target(current):
        raise ValidationError("Choose an earlier snapshot of the same backlink target.")
    source = SourceScope(project)
    result = backlink_sample_compare(previous, scoped_sample(previous, previous_output, source),
                                     current, scoped_sample(current, current_output, source))
    base = result["base"]
    collected = base["collected_at"]
    return {"method": COMPARE_METHOD + "/backlink_sample/" + result["method"],
            "previous_as_of": collected[:10] if type(collected) is str else None,
            "previous_source": {"job_id": previous.pk, "scope": base["scope"], "hostname": base["hostname"]},
            "evidence_label": "provider_index_sample_membership_compare_not_link_gain_or_loss",
            "data": {"previous_retained_rows": base["retained_rows"], "previous_has_more": base["has_more"],
                     "previous_provider_reported_total": base["provider_reported_total"],
                     "referring_pages": result["referring_pages"]["counts"],
                     "referring_hosts": result["referring_hosts"]["counts"],
                     "absence_meaning": result["absence_meaning"]},
            "limitations": list(BACKLINK_COMPARE_LIMITATIONS)}


COMPARERS = {"site_health": _site_health, "backlink_sample": _backlink_sample}


def check_compare_request(kind, source_id, compare_source_id):
    """Shape and order rules, checked before any lookup so a refusal never tells whether an id exists."""
    if compare_source_id is None:
        return
    if type(kind) is not str or kind not in COMPARERS:
        raise ValidationError("This report widget has no compare-to source.")
    if type(compare_source_id) is not int or type(source_id) is not int or compare_source_id <= 0:
        raise ValidationError("Choose an earlier source of the same kind to compare with.")
    if compare_source_id >= source_id:
        raise ValidationError("The compare-to source must be earlier than the widget's source.")


def build_comparison(project, kind, source_id, compare_source_id):
    """The frozen comparison block; PermissionDenied for an unknown or other-project source (never which),
    ValidationError for a pair that cannot be compared (other target, other method version)."""
    check_compare_request(kind, source_id, compare_source_id)
    comparison = COMPARERS[kind](project, source_id, compare_source_id)
    if set(comparison) != COMPARISON_KEYS:
        raise ValidationError("Report comparison has an unexpected shape.")
    return comparison


def compare_id_of(widget):
    """The compare-to id a stored widget was built with, or None."""
    comparison = widget.get("comparison")
    if comparison is None:
        return None
    return comparison["previous_source"][SOURCE_ID_KEYS[widget["kind"]]]
