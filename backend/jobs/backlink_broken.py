"""C08.1b1 broken-backlink candidates (`backlink-broken-candidates-v1`): own-project link targets that the index reports as
broken, cross-checked against the project's latest completed crawl.

Read at request time from one stored own-project `collect_backlink_index` sample (no model, nothing is built or recorded,
no provider call, no crawl is started). The provider's `is_broken` flag and `url_to_status_code` are claims made at the
index's crawl date. A target becomes a "redirect or restore" candidate only when the project's own crawl fetched that exact
URL and saw an HTTP error; the crawl covers at most 25 pages, so a target outside it stays listed as `not_in_crawl`, never
a candidate and never "live".

C08.1b2 records the `candidate_crawl_confirmed` targets as immutable Findings (manager, explicit request) for the existing
human `review_finding` flow; nothing else is recorded and no Opportunity or Action is created here.
"""
import hashlib
import json
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.views.decorators.http import require_GET, require_POST

from tenancy.models import Organization, Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .backlink_compare import _sample, _summary
from .backlink_index import HANDLER, scope_block, scoped_sample
from .models import CrawlPageSnapshot, CrawlRun, Finding, JobRun, JobStatus
from .site_health_api import _SCORABLE, _crawl_id, _error, _response

METHOD = "backlink-broken-candidates-v1"
STATES = ("candidate_crawl_confirmed", "provider_stale", "crawl_inconclusive", "not_in_crawl", "no_completed_crawl")
SUGGESTED_ACTION = "redirect_or_restore"
SAMPLE_PAGES = 3
RULES = (
    "the sample is the stored 20-record index sample of one own-project target; it is not a complete backlink profile",
    "a link target is flagged when the provider marked it broken or stored a 4xx or 5xx status for it; both are claims "
    "at the index's crawl date, not a current check",
    "the project's latest completed crawl is read for the exact flagged URL (the crawl's requested URL, compared as "
    "stored); the crawl is limited to 25 pages, so most flagged URLs are not in it",
    "a flagged URL is a redirect-or-restore candidate only when that crawl saw it end in a 4xx or 5xx status",
    "a crawl that ended in a 2xx status makes the provider flag stale, including when the URL redirects to a live "
    "page; a crawl error, a 304, a 1xx, a 3xx end status or a reused page is inconclusive",
    "a flagged URL the crawl did not fetch, or a project without a completed crawl, is listed but is never a "
    "candidate and is never treated as live",
    "candidates are suggestions only: choosing to redirect or restore a page is a human decision and nothing is "
    "changed or recorded here",
)


def is_flagged(row):
    """True when the stored row says its target is broken (provider flag or a stored 4xx/5xx target status)."""
    status = row.get("target_status_code")
    return row.get("provider_is_broken") is True or (type(status) is int and status >= 400)


def crawl_state(page):
    """The crawl cross-check for one flagged URL from its stored crawl page (None = not fetched by that crawl)."""
    if page is None:
        return "not_in_crawl"
    status = page.status_code
    if page.error_category or page.reused_from_id or type(status) is not int:
        return "crawl_inconclusive"
    if status >= 400:
        return "candidate_crawl_confirmed"
    if 200 <= status < 300:
        return "provider_stale"
    return "crawl_inconclusive"


def flagged_targets(rows):
    """Flagged rows grouped by their own target URL, in URL order, with the evidence kept per target."""
    groups, without_target = {}, 0
    for row in rows:
        if not is_flagged(row):
            continue
        url = row.get("url_to")
        if type(url) is not str or not url:
            without_target += 1
            continue
        groups.setdefault(url, []).append(row)
    targets = []
    for url in sorted(groups):
        group = groups[url]
        statuses = sorted({row["target_status_code"] for row in group if type(row.get("target_status_code")) is int})
        targets.append({"url": url, "flagged_links": len(group),
                        "referring_hosts": len({row.get("referring_host") for row in group}),
                        "provider_marked_broken": any(row.get("provider_is_broken") is True for row in group),
                        "provider_target_status_codes": statuses,
                        "sample_links": [{"url_from": row.get("url_from"), "last_seen": row.get("last_seen")}
                                         for row in group[:SAMPLE_PAGES]]})
    return targets, without_target


def latest_crawl(project):
    """The project's newest completed scorable crawl (the filter the site health score uses), or None."""
    return (CrawlRun.objects.filter(project=project, completed_at__isnull=False, job__status__in=_SCORABLE)
            .order_by("-completed_at", "-pk").first())


def broken_candidates(output, *, run=None, pages=None):
    """Candidates for one eligible (already scoped) sample output.

    `run` is the latest completed crawl (or None) and `pages` maps a crawl page's requested URL to its stored row."""
    targets, without_target = flagged_targets(output["rows"])
    counts = dict.fromkeys(STATES, 0)
    rows = []
    for target in targets:
        if run is None:
            state, page = "no_completed_crawl", None
        else:
            page = (pages or {}).get(target["url"])
            state = crawl_state(page)
        counts[state] += 1
        redirected = bool(page is not None and state == "provider_stale"
                          and (page.redirect_chain or (page.final_url and page.final_url != page.requested_url)))
        rows.append({**target, "state": state, "candidate": state == "candidate_crawl_confirmed",
                     "suggested_action": SUGGESTED_ACTION if state == "candidate_crawl_confirmed" else None,
                     "crawl_status_code": page.status_code if page is not None else None,
                     "crawl_final_url": page.final_url or None if page is not None else None,
                     "crawl_error_category": page.error_category or None if page is not None else None,
                     "crawl_redirected_to_live": redirected})
    return {"method": METHOD,
            "counts": {"rows": len(output["rows"]), "flagged_targets": len(rows), "candidates": counts["candidate_crawl_confirmed"],
                       "flagged_rows_without_target_url": without_target, **{state: counts[state] for state in STATES}},
            "rows": rows,
            "status_meaning": "provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification",
            "absence_meaning": "a_url_missing_from_the_crawl_or_the_sample_is_never_live_or_fixed",
            "suggested_action": SUGGESTED_ACTION,
            "methodology": {"method": METHOD, "rules": list(RULES)}}


def _crawl_block(run):
    if run is None:
        return {"state": "no_completed_crawl", "crawl_run_id": None, "completed_at": None, "pages_observed": None,
                "page_limit": None}
    return {"state": "used", "crawl_run_id": run.pk, "completed_at": run.completed_at.isoformat(),
            "pages_observed": run.pages_observed, "page_limit": run.page_limit}


def own_snapshot(project, target_id):
    """(job, stored output) of one of this project's snapshots that passes the evidence gate, else (None, None)."""
    target = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                    status=JobStatus.SUCCEEDED, cancellation__isnull=True, pk=target_id)
              .select_related("project__organization", "actor").first())
    output = _sample(target) if target is not None else None
    return (None, None) if output is None else (target, output)


def cross_check(project, target, output, source=None):
    """The scoped sample, the latest completed crawl and that crawl's pages for the flagged URLs (one read path)."""
    output = scoped_sample(target, output, source or SourceScope(project))
    run = latest_crawl(project)
    urls = [row["url"] for row in flagged_targets(output["rows"])[0]]
    pages = {}
    if run is not None and urls:
        pages = {page.requested_url: page for page in CrawlPageSnapshot.objects.filter(
            project=project, crawl_run=run, requested_url__in=urls)}
    return output, run, pages


# C08.1b2: Findings from crawl-confirmed candidates.
FINDING_DETECTOR = "broken_backlink_target_crawl_confirmed_candidate"
FINDING_CONFIDENCE = "candidate_index_claim_crawl_confirmed"
FINDING_FIELD = "source_backlink"
MAX_FINDINGS = 100
MAX_EVIDENCE_BYTES = 3800
MAX_EVIDENCE_TEXT = 512


def _text(value, limit=MAX_EVIDENCE_TEXT):
    return value if type(value) is str and len(value) <= limit else None


def _size(evidence):
    return len(json.dumps(evidence, allow_nan=False, separators=(",", ":")).encode())


def finding_evidence(target, output, run, row):
    """Bounded (< 4 KiB) evidence of one crawl-confirmed target; sample links are dropped last-first to fit."""
    links = [{"url_from": _text(link.get("url_from")), "last_seen": _text(link.get("last_seen"), 64)}
             for link in row["sample_links"]]
    evidence = {"source": "backlink_index_sample", "method": METHOD, "target_job_id": target.pk,
                "collected_at": _text(output.get("collected_at"), 64), "crawl_run_id": run.pk,
                "crawl_completed_at": run.completed_at.isoformat(), "state": row["state"],
                "crawl_status_code": row["crawl_status_code"], "flagged_links": row["flagged_links"],
                "referring_hosts": row["referring_hosts"], "provider_marked_broken": row["provider_marked_broken"],
                "provider_target_status_codes": row["provider_target_status_codes"][:10],
                "sample_links": links, "sample_links_omitted": 0, "suggested_action": SUGGESTED_ACTION,
                "interpretation": "index_claim_confirmed_by_one_project_crawl_not_current_link_verification"}
    while evidence["sample_links"] and _size(evidence) > MAX_EVIDENCE_BYTES:
        evidence["sample_links"] = evidence["sample_links"][:-1]
        evidence["sample_links_omitted"] += 1
    return evidence


def _fingerprint(target, url):
    return hashlib.sha256(json.dumps([METHOD, FINDING_FIELD, target.pk, FINDING_DETECTOR, url, ""],
                                     separators=(",", ":")).encode()).hexdigest()


def record_broken_backlink_findings(*, project, actor, target_job_id):
    """Record each `candidate_crawl_confirmed` target of one own-project snapshot as a Finding (manager).

    Idempotent per (method, snapshot, URL): an existing Finding for the same target is returned as it is, even when a
    newer crawl confirmed it again (its evidence names the crawl it was recorded from). Targets outside the current
    exact project page scope are skipped and counted; at most 100 are recorded per request."""
    from .findings import in_scope_page_url
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        target, output = own_snapshot(project, target_job_id)
        if target is None:
            raise ValidationError("Choose one current backlink snapshot from this project.")
        if target.input_snapshot.get("scope") != "project":
            raise ValidationError("Choose an own-project backlink snapshot.")
        output, run, pages = cross_check(project, target, output)
        if run is None:
            raise ValidationError("Complete a crawl of this project first.")
        rows = [row for row in broken_candidates(output, run=run, pages=pages)["rows"] if row["candidate"]]
        saved, skipped, truncated = [], 0, False
        for row in rows:
            url = row["url"]
            if len(url) > 2048 or not in_scope_page_url(project, url):
                skipped += 1
                continue
            if len(saved) >= MAX_FINDINGS:
                truncated = True
                break
            fingerprint = _fingerprint(target, url)
            existing = Finding.objects.filter(project=project, fingerprint=fingerprint).first()
            if existing is not None:
                if (existing.source_backlink_id != target.pk or existing.method_version != METHOD
                        or existing.detector != FINDING_DETECTOR or existing.subject != url):
                    raise ValidationError("An existing finding differs from this snapshot.")
                saved.append(existing)
                continue
            saved.append(Finding.objects.create(project=project, actor=actor, source_backlink=target,
                detector=FINDING_DETECTOR, method_version=METHOD, subject=url, fingerprint=fingerprint,
                evidence=finding_evidence(target, output, run, row), confidence=FINDING_CONFIDENCE))
        return saved, {"candidates": len(rows), "recorded": len(saved), "skipped_out_of_scope": skipped,
                       "truncated": truncated, "crawl_run_id": run.pk}


def validate_backlink_finding(finding):
    """Model-level shape check for a Finding whose source is a backlink snapshot."""
    source = finding.source_backlink
    if (source.handler != HANDLER or source.input_snapshot.get("scope") != "project"
            or finding.method_version != METHOD or finding.detector != FINDING_DETECTOR
            or type(finding.evidence) is not dict or finding.evidence.get("target_job_id") != source.pk):
        raise ValidationError("A backlink finding needs its own-project snapshot evidence.")


def _evidence_snapshot(project, finding):
    """(job, output) when the Finding's own evidence still stands (snapshot gate, own scope, exact page URL), else None."""
    from .findings import in_scope_page_url
    if (finding.source_backlink_id is None or finding.method_version != METHOD
            or finding.detector != FINDING_DETECTOR or type(finding.evidence) is not dict
            or finding.evidence.get("target_job_id") != finding.source_backlink_id
            or not in_scope_page_url(project, finding.subject)):
        return None
    target, output = own_snapshot(project, finding.source_backlink_id)
    if target is None or target.input_snapshot.get("scope") != "project":
        return None
    return target, output


def broken_backlink_evidence_current(*, project, finding):
    """Evidence half only, for the Action steps after review: the redirect or restore that fixes the page must not make
    its own Action's source stale."""
    return _evidence_snapshot(project, finding) is not None


def confirmed_urls(project, target, output):
    """The URLs the latest completed crawl still confirms broken for one eligible snapshot (empty without a crawl)."""
    output, run, pages = cross_check(project, target, output)
    if run is None:
        return set()
    return {row["url"] for row in broken_candidates(output, run=run, pages=pages)["rows"] if row["candidate"]}


def broken_backlink_finding_current(*, project, finding, confirmed=None):
    """Current only while the evidence stands and the project's latest completed crawl still confirms the URL broken.
    A newer crawl that saw it live, did not fetch it or was inconclusive makes the Finding stale (fail closed).
    `confirmed` maps a snapshot id to its `confirmed_urls`, so a list computes each snapshot once."""
    found = _evidence_snapshot(project, finding)
    if found is None:
        return False
    target, output = found
    if confirmed is None:
        return finding.subject in confirmed_urls(project, target, output)
    if target.pk not in confirmed:
        confirmed[target.pk] = confirmed_urls(project, target, output)
    return finding.subject in confirmed[target.pk]


@require_GET
def project_backlink_broken(request, organization_id, project_id):
    """GET ?target=<job_id> (viewer): flagged broken link targets of one own-project snapshot, cross-checked with a crawl."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Broken backlink candidates are unavailable.", HTTPStatus.FORBIDDEN)
    try:
        if set(request.GET) != {"target"} or len(request.GET.getlist("target")) != 1:
            raise ValidationError("Choose a snapshot.")
        target_id = _crawl_id(request.GET["target"])
    except ValidationError:
        return _error("Choose one backlink snapshot from this project.", HTTPStatus.BAD_REQUEST)
    target, output = own_snapshot(project, target_id)
    if output is None:
        return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
    if target.input_snapshot.get("scope") != "project":
        return _error("Choose an own-project backlink snapshot.", HTTPStatus.BAD_REQUEST)
    source = SourceScope(project)
    output, run, pages = cross_check(project, target, output, source)
    body = {**broken_candidates(output, run=run, pages=pages), "target": _summary(target, output),
            "crawl": _crawl_block(run)}
    block = scope_block(target, source)
    if block is not None:
        body["scope"] = block
    return _response({"project_id": project.pk, **body})


@require_POST
def project_backlink_broken_findings(request, organization_id, project_id):
    """POST `{"target": <job_id>}` (owner/admin): record this snapshot's crawl-confirmed candidates as Findings."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
    except PermissionDenied:
        return _error("You cannot record backlink findings for this project.", HTTPStatus.FORBIDDEN)
    try:
        if len(request.body) > 256:
            raise ValidationError("Choose a snapshot.")
        data = json.loads(request.body)
        if type(data) is not dict or set(data) != {"target"} or type(data["target"]) is not int or data["target"] < 1:
            raise ValidationError("Choose a snapshot.")
    except (UnicodeError, ValueError, ValidationError):
        return _error("Choose one backlink snapshot from this project.", HTTPStatus.BAD_REQUEST)
    if own_snapshot(project, data["target"])[0] is None:
        return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
    if not ratelimit.consume(request, action="finding_materialize", user=request.user):
        return _error("Finding requests are temporarily limited.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        findings, counts = record_broken_backlink_findings(project=project, actor=request.user,
                                                           target_job_id=data["target"])
    except PermissionDenied:
        return _error("You cannot record backlink findings for this project.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error("A completed crawl and an own-project snapshot are required.", HTTPStatus.CONFLICT)
    return _response({"project_id": project.pk, "target_job_id": data["target"],
                      "finding_ids": [finding.pk for finding in findings], **counts,
                      "status": "recorded_candidate_evidence_not_prioritized"}, HTTPStatus.CREATED)
