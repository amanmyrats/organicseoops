"""C08.1a backlink sample changes (`backlink-sample-changes-v1`): the provider-reported new and lost links in one stored
20-record backlink index sample, with a deterministic reason for each lost link and a per-referring-host roll-up.

Read at request time from one stored `collect_backlink_index` output (no model, nothing is built, no provider call).
Everything here restates fields the provider reported at its index crawl dates (`is_new`, `is_lost`, the referring
page's HTTP status); nothing is independently verified, so every state is a provider claim. A link that is merely absent
from a newer sample is never lost (`backlink-sample-compare-v1` shows entered/left membership). The reason is derived
only from the stored referring-page status and is `reason_not_reported` when the provider gave none.
"""
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .backlink_compare import _sample, _summary
from .backlink_index import HANDLER, scope_block, scoped_sample
from .models import JobRun, JobStatus
from .site_health_api import _crawl_id, _error, _response

METHOD = "backlink-sample-changes-v1"
ROW_FIELDS = ("url_from", "url_to", "referring_host", "link_kind", "anchor", "anchor_truncated", "attributes", "first_seen",
              "previous_seen", "last_seen", "provider_dofollow", "source_status_code", "target_status_code")
REASONS = ("source_page_gone", "source_page_error", "source_page_redirected", "link_not_found_on_source_page",
           "reason_not_reported")
RULES = (
    "the sample is the stored 20-record index sample of one target, ordered by the provider's last-seen date; it is "
    "not a complete backlink profile",
    "new and lost are the provider's own is-new and is-lost flags at the index's crawl dates, never independent "
    "link or HTTP verification",
    "the lost reason is read from the referring page's status the provider stored: 404 or 410 means the page is "
    "gone, another 4xx or 5xx an error, 3xx a redirect, 2xx that the page loads but the link was not found; "
    "without a status the reason is not reported",
    "a link missing from a later sample is not lost: see the sample compare for rows that entered or left",
    "a referring host is lost when every retained row is lost, new when every retained row is new, mixed when it has "
    "both or only some, unchanged when the provider reported the flags and none is set, and not reported when it "
    "reported none",
)


def lost_reason(row):
    """The reason for a provider-lost row, from the stored referring-page status only."""
    status = row.get("source_status_code")
    if type(status) is not int:
        return "reason_not_reported"
    if status in (404, 410):
        return "source_page_gone"
    if status >= 400:
        return "source_page_error"
    if 300 <= status < 400:
        return "source_page_redirected"
    return "link_not_found_on_source_page"


def _view(row, **extra):
    return {**{field: row.get(field) for field in ROW_FIELDS}, **extra}


def host_state(rows):
    """One referring host's state from its retained rows' provider flags."""
    lost = sum(row.get("provider_is_lost") is True for row in rows)
    new = sum(row.get("provider_is_new") is True for row in rows)
    reported = any(row.get("provider_is_lost") is not None or row.get("provider_is_new") is not None for row in rows)
    if not reported:
        state = "not_reported"
    elif lost == len(rows):
        state = "lost"
    elif new == len(rows) and not lost:
        state = "new"
    elif lost or new:
        state = "mixed"
    else:
        state = "unchanged"
    return state, new, lost


def sample_changes(output):
    """Changes of one eligible (already scoped) sample output."""
    rows = output["rows"]
    lost_rows, new_rows = [], []
    reasons = dict.fromkeys(REASONS, 0)
    for row in rows:
        if row.get("provider_is_lost") is True:
            reason = lost_reason(row)
            reasons[reason] += 1
            lost_rows.append(_view(row, reason=reason))
        if row.get("provider_is_new") is True:
            new_rows.append(_view(row))
    by_host = {}
    for row in rows:
        by_host.setdefault(row["referring_host"], []).append(row)
    host_counts = dict.fromkeys(("new", "lost", "mixed", "unchanged", "not_reported"), 0)
    hosts = []
    for host in sorted(by_host):
        state, new, lost = host_state(by_host[host])
        host_counts[state] += 1
        hosts.append({"hostname": host, "retained_rows": len(by_host[host]), "new_links": new, "lost_links": lost,
                      "state": state})
    flags_not_reported = sum(row.get("provider_is_lost") is None and row.get("provider_is_new") is None for row in rows)
    return {"method": METHOD,
            "counts": {"rows": len(rows), "provider_new": len(new_rows), "provider_lost": len(lost_rows),
                       "flags_not_reported": flags_not_reported},
            "lost": {"reasons": reasons, "rows": lost_rows}, "new": {"rows": new_rows},
            "referring_hosts": {"counts": host_counts, "rows": hosts},
            "status_meaning": "provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification",
            "absence_meaning": "absence_from_sample_never_proves_unlinked_or_lost",
            "methodology": {"method": METHOD, "rules": list(RULES)}}


@require_GET
def project_backlink_changes(request, organization_id, project_id):
    """GET ?target=<job_id> (viewer): the provider-reported new and lost links of one stored backlink snapshot."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Backlink changes are unavailable.", HTTPStatus.FORBIDDEN)
    try:
        if set(request.GET) != {"target"} or len(request.GET.getlist("target")) != 1:
            raise ValidationError("Choose a snapshot.")
        target_id = _crawl_id(request.GET["target"])
    except ValidationError:
        return _error("Choose one backlink snapshot from this project.", HTTPStatus.BAD_REQUEST)
    target = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                    status=JobStatus.SUCCEEDED, cancellation__isnull=True, pk=target_id)
              .select_related("project__organization", "actor").first())
    output = _sample(target) if target is not None else None
    if output is None:
        return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
    source = SourceScope(project)
    output = scoped_sample(target, output, source)
    body = {**sample_changes(output), "target": _summary(target, output)}
    block = scope_block(target, source)
    if block is not None:
        body["scope"] = block
    return _response({"project_id": project.pk, **body})
