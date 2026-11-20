"""C04.1d backlink sample compare (`backlink-sample-compare-v1`): which referring pages and referring hosts entered or
left the stored 20-record backlink index sample between two snapshots of the same target, in the shared
`snapshot_diff` vocabulary.

Membership only, read at request time from stored `collect_backlink_index` outputs (no model, nothing is built, no
provider call). Keys: the referring page is `url_from` exactly as stored (unique per snapshot: `parse_snapshot`
rejects a repeat), the referring host is the stored `referring_host`; `url_to`, link kind, anchor and the provider
flags are attributes served beside the state, never part of the key. Every sample is incomplete
(`absence_meaning`: absence never proves a lost or missing link), so a row absent on one side is always
`entered`/`left`, never `new`/`lost`, even when the provider reported no more records.
"""
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .backlink_index import HANDLER, LIMIT, METHOD as INDEX_METHOD, scope_block, scoped_sample, source_current
from .models import JobRun, JobStatus
from .site_health_api import _crawl_id, _error, _response
from .snapshot_diff import ABSENT, STATES, classify

METHOD = "backlink-sample-compare-v1"
SCAN = 50  # previous-snapshot candidates checked for eligibility when no base is given
PAGE_FIELDS = ("url_to", "link_kind", "anchor", "anchor_truncated", "first_seen", "last_seen", "provider_is_new",
               "provider_is_lost", "provider_dofollow")
RULES = (
    "both snapshots are stored 20-record index samples of the same scope and hostname, ordered by the provider's "
    "last-seen date; neither is a complete backlink profile",
    "a referring page is keyed by its exact source URL, a referring host by its hostname; another scheme or a "
    "trailing slash reads as a different page",
    "entered/left means the page or host entered or left the stored sample, never that a link was gained or lost: "
    "more recently seen records can push a row out of the sample",
    "unchanged means present in both samples; the linked URL, anchor and provider flags are shown beside it",
    "provider is-new/is-lost flags and reported totals are provider estimates at the index's crawl dates and never "
    "decide a state",
    "without an earlier snapshot of the same target every row is no_baseline",
)


def _sample(job):
    """The stored output of an eligible snapshot, or None. Mirrors the evidence gate of `job_payload` (only a
    current source shows rows) and the shape checks of `authority_link_index._snapshot`, for either scope."""
    output = job.output
    if (job.status != JobStatus.SUCCEEDED or job.method_version != INDEX_METHOD or type(output) is not dict
            or output.get("method") != INDEX_METHOD or output.get("target_source") != job.config_snapshot.get("target_source")
            or type(output.get("rows")) is not list or len(output["rows"]) > LIMIT
            or any(type(row) is not dict or type(row.get("url_from")) is not str
                   or type(row.get("referring_host")) is not str for row in output["rows"])
            or not source_current(job)):
        return None
    return output


def _target(job):
    return job.input_snapshot.get("scope"), job.config_snapshot.get("target_source", {}).get("hostname")


def _summary(job, output):
    return {"job_id": job.pk, "collected_at": output.get("collected_at"), "scope": job.input_snapshot["scope"],
            "origin": job.input_snapshot["origin"], "hostname": output["target_source"]["hostname"],
            "retained_rows": len(output["rows"]), "has_more": output.get("has_more"),
            "excluded_records": output.get("excluded_records"),
            "provider_reported_total": output.get("provider_reported_total"),
            "provider_rows_returned": output.get("provider_rows_returned")}


def compare_members(previous, current):
    """`previous` (None = no baseline) and `current` map key -> attributes. Rows `{key, state, previous, current}` in
    key order and counts for every state; absence is never definite (`entered`/`left` only)."""
    counts = dict.fromkeys(STATES, 0)
    rows = []
    for key in sorted(set(previous or {}) | set(current)):
        before, after = (previous or {}).get(key), current.get(key)
        state = "no_baseline" if previous is None else classify(
            ABSENT if before is None else True, ABSENT if after is None else True, higher_is_better=True,
            before_complete=False, after_complete=False)
        counts[state] += 1
        rows.append({"key": key, "state": state, "previous": before, "current": after})
    return rows, counts


def _pages(output):
    return {row["url_from"]: {field: row.get(field) for field in PAGE_FIELDS} for row in output["rows"]}


def _hosts(output):
    hosts = {}
    for row in output["rows"]:
        hosts.setdefault(row["referring_host"], {"retained_rows": 0})["retained_rows"] += 1
    return hosts


def backlink_sample_compare(base, base_output, target, target_output):
    """Compare two eligible snapshots of one target (`base` None = no baseline)."""
    page_rows, page_counts = compare_members(None if base is None else _pages(base_output), _pages(target_output))
    host_rows, host_counts = compare_members(None if base is None else _hosts(base_output), _hosts(target_output))
    return {"method": METHOD, "base": None if base is None else _summary(base, base_output),
            "target": _summary(target, target_output),
            "referring_pages": {"counts": page_counts, "rows": page_rows},
            "referring_hosts": {"counts": host_counts, "rows": host_rows},
            "absence_meaning": "absence_from_sample_never_proves_unlinked_or_lost",
            "methodology": {"method": METHOD, "rules": list(RULES)}}


@require_GET
def project_backlink_compare(request, organization_id, project_id):
    """GET ?target=<job_id>[&base=<job_id>] (viewer): referring pages/hosts that entered or left the stored sample
    between two snapshots of one target; without `base`, the previous eligible snapshot of the same target."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Backlink comparison is unavailable.", HTTPStatus.FORBIDDEN)
    try:
        keys = set(request.GET)
        if "target" not in keys or keys - {"base", "target"} or any(len(request.GET.getlist(k)) != 1 for k in keys):
            raise ValidationError("Choose snapshots.")
        target_id = _crawl_id(request.GET["target"])
        base_id = _crawl_id(request.GET["base"]) if "base" in keys else None
        if base_id == target_id:
            raise ValidationError("Choose two different snapshots.")
    except ValidationError:
        return _error("Choose two different backlink snapshots from this project.", HTTPStatus.BAD_REQUEST)
    jobs = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                  status=JobStatus.SUCCEEDED, cancellation__isnull=True)
            .select_related("project__organization", "actor"))
    target = jobs.filter(pk=target_id).first()
    target_output = _sample(target) if target is not None else None
    if target_output is None:
        return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
    scope, hostname = _target(target)
    base, base_output = None, None
    if base_id is not None:
        base = jobs.filter(pk=base_id).first()
        base_output = _sample(base) if base is not None else None
        if base_output is None:
            return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
        if _target(base) != (scope, hostname):
            return _error("Choose two snapshots of the same backlink target.", HTTPStatus.BAD_REQUEST)
    else:
        candidates = (jobs.filter(pk__lt=target.pk, input_snapshot__scope=scope,
                                  config_snapshot__target_source__hostname=hostname).order_by("-pk")[:SCAN])
        for candidate in candidates:
            base_output = _sample(candidate)
            if base_output is not None:
                base = candidate
                break
    source = SourceScope(project)  # One counter across both samples: rows left out are stored sample rows, not pages.
    base_output = None if base is None else scoped_sample(base, base_output, source)
    target_output = scoped_sample(target, target_output, source)
    body = backlink_sample_compare(base, base_output, target, target_output)
    block = scope_block(target, source)
    if block is not None:
        body["scope"] = block
    return _response({"project_id": project.pk, **body})
