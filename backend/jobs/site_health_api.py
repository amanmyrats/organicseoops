"""CI-01 site health API (C01.2–C01.5a): stored per-crawl snapshots, one snapshot's detail, a two-crawl
comparison, manager suppressions and saved URL segments, all project-scoped. Scores and comparisons apply current
suppressions and, with `?segment=<id>`, one of the project's segments."""
import json
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import F, Q
from django.http import JsonResponse
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .models import (CrawlRun, JobStatus, SiteHealthCustomIssue, SiteHealthSegment, SiteHealthSnapshot,
                     SiteHealthSuppression)
from .site_health import (MAX_HISTORY, MAX_SEGMENTS, METHOD_VERSION, SegmentConflict, SuppressionConflict,
                          active_suppressions, build_site_health_snapshot, compare_health, create_segment,
                          delete_segment, methodology, revoke_suppression, segment_summary, snapshot_detail,
                          snapshot_summary, suppress_issue, suppression_summary)
from .site_health_custom import (MAX_CUSTOM_ISSUES, CustomIssueConflict, create_custom_issue, crawl_page_facts,
                                 custom_issue_rows, custom_issue_summary, delete_custom_issue, grammar)

_SCORABLE = [JobStatus.SUCCEEDED, JobStatus.PARTIALLY_SUCCEEDED]
MAX_LISTED = 200


def _response(data, status=HTTPStatus.OK):
    response = JsonResponse(data, status=status)
    response["Cache-Control"] = "private, no-store"
    return response


def _error(message, status):
    return _response({"errors": [{"message": message}]}, status)


def _authorized_project(request, organization_id, project_id, action):
    """Return (project, None) or (None, error response)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return None, _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=action)
    except PermissionDenied:
        return None, _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
    return project, None


def _crawl_id(value):
    if value is None or not value.isascii() or not value.isdecimal() or len(value) > 18 or int(value) < 1:
        raise ValidationError("Choose a crawl from this project.")
    return int(value)


def _segment(request, project):
    """The `?segment=<id>` of this project: (None, None) without one, (segment, None), or (None, error).

    An unknown or foreign id is not found; it never falls back to the whole-site score.
    """
    if "segment" not in request.GET:
        return None, None
    try:
        segment_id = _crawl_id(request.GET.get("segment"))
    except ValidationError:
        return None, _error("Choose a segment from this project.", HTTPStatus.BAD_REQUEST)
    segment = SiteHealthSegment.objects.filter(pk=segment_id, project=project).first()
    if segment is None:
        return None, _error("Segment not found.", HTTPStatus.NOT_FOUND)
    return segment, None


def _with_segment(data, segment, viewer):
    """Echo the segment only when one was asked for, so the whole-site response stays unchanged."""
    return data if segment is None else {**data, "segment": segment_summary(segment, viewer)}


@require_http_methods(["GET", "POST"])
def project_site_health(request, organization_id, project_id):
    """GET lists stored snapshots (viewer, optional ?segment=); POST {crawl_run_id} stores one (manager)."""
    action = Action.MANAGE_PROJECT if request.method == "POST" else Action.VIEW_PROJECT
    project, error = _authorized_project(request, organization_id, project_id, action)
    if error:
        return error
    if request.method == "POST":
        try:
            if len(request.body) > 1024:
                raise ValidationError("Choose one crawl.")
            data = json.loads(request.body)
            if (type(data) is not dict or set(data) != {"crawl_run_id"} or type(data["crawl_run_id"]) is not int
                    or data["crawl_run_id"] < 1):
                raise ValidationError("Choose one crawl.")
        except (UnicodeError, ValueError, ValidationError):
            return _error("Choose one crawl from this project.", HTTPStatus.BAD_REQUEST)
        # The builder has no actor or project check of its own: scope the crawl to this project first.
        run = CrawlRun.objects.filter(pk=data["crawl_run_id"], project=project, completed_at__isnull=False,
                                      job__status__in=_SCORABLE).first()
        if run is None:
            return _error("Crawl not found.", HTTPStatus.NOT_FOUND)
        existed = SiteHealthSnapshot.objects.filter(project=project, crawl_run=run,
                                                    method_version=METHOD_VERSION).exists()
        try:
            snapshot = build_site_health_snapshot(run.pk)
        except (ValidationError, PermissionDenied):
            return _error("Crawl evidence is unavailable or changed.", HTTPStatus.CONFLICT)
        return _response({"project_id": project.pk,
                          "snapshot": snapshot_summary(snapshot, active_suppressions(project))},
                         HTTPStatus.OK if existed else HTTPStatus.CREATED)
    segment, error = _segment(request, project)
    if error:
        return error
    prefix = segment.path_prefix if segment else None
    stored = SiteHealthSnapshot.objects.filter(project=project, method_version=METHOD_VERSION)
    snapshots = list(stored.select_related("crawl_run").order_by("-crawl_run__completed_at", "-crawl_run_id")[:21])
    # Completed crawls the POST above would accept but that have no snapshot yet (the page's selector, C01.4).
    unscored = list(CrawlRun.objects.filter(project=project, completed_at__isnull=False, job__status__in=_SCORABLE)
                    .exclude(pk__in=stored.values("crawl_run_id")).select_related("job")
                    .order_by("-completed_at", "-pk")[:21])
    suppressed = active_suppressions(project)
    return _response(_with_segment({"project_id": project.pk, "method_version": METHOD_VERSION,
                      "snapshots": [snapshot_summary(item, suppressed, prefix) for item in snapshots[:20]],
                      "has_more": len(snapshots) > 20, "active_suppressions": len(suppressed),
                      "unscored_crawls": [{"crawl_run_id": run.pk, "crawl_completed_at": run.completed_at.isoformat(),
                                           "pages_observed": run.pages_observed, "page_limit": run.page_limit,
                                           "status": run.job.status} for run in unscored[:20]],
                      "unscored_has_more": len(unscored) > 20,
                      "methodology": methodology()}, segment, request.user))


@require_GET
def project_site_health_detail(request, organization_id, project_id, crawl_run_id):
    """GET one stored snapshot with issue rows, change vs the previous snapshot and history (viewer, C01.4a)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    segment, error = _segment(request, project)
    if error:
        return error
    stored = SiteHealthSnapshot.objects.filter(project=project, method_version=METHOD_VERSION).select_related("crawl_run")
    # Reads never build: a crawl without a stored snapshot of this project is not found.
    snapshot = stored.filter(crawl_run_id=crawl_run_id).first()
    if snapshot is None:
        return _error("Site health snapshot not found.", HTTPStatus.NOT_FOUND)
    completed = snapshot.crawl_run.completed_at
    earlier = [] if completed is None else list(
        stored.filter(Q(crawl_run__completed_at__lt=completed)
                      | Q(crawl_run__completed_at=completed, crawl_run_id__lt=snapshot.crawl_run_id))
        .order_by("-crawl_run__completed_at", "-crawl_run_id")[:MAX_HISTORY - 1])
    history = list(reversed(earlier)) + [snapshot]
    prefix = segment.path_prefix if segment else None
    try:
        detail = snapshot_detail(snapshot, history, active_suppressions(project), prefix)
        # Custom issues (C01.5b): listed per crawl in their own list, never scored.
        items = list(SiteHealthCustomIssue.objects.filter(project=project).order_by("name", "id")[:MAX_CUSTOM_ISSUES])
        custom = custom_issue_rows(items, history, crawl_page_facts(project, history) if items else {}, prefix)
    except ValidationError:
        return _error("Site health snapshot is unavailable.", HTTPStatus.CONFLICT)
    return _response(_with_segment({"project_id": project.pk, **detail, "custom_issues": custom}, segment,
                                   request.user))


@require_GET
def project_site_health_compare(request, organization_id, project_id):
    """GET ?base=<crawl_run_id>&target=<crawl_run_id>: new and fixed issues per type between two stored snapshots."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    try:
        if set(request.GET) - {"segment"} != {"base", "target"}:
            raise ValidationError("Choose two crawls.")
        base_id, target_id = _crawl_id(request.GET.get("base")), _crawl_id(request.GET.get("target"))
        if base_id == target_id:
            raise ValidationError("Choose two different crawls.")
    except ValidationError:
        return _error("Choose two different crawls from this project.", HTTPStatus.BAD_REQUEST)
    segment, error = _segment(request, project)
    if error:
        return error
    # Reads never build snapshots; both must already be stored for this project and method.
    stored = {item.crawl_run_id: item for item in SiteHealthSnapshot.objects.filter(
        project=project, method_version=METHOD_VERSION, crawl_run_id__in=[base_id, target_id])
        .select_related("crawl_run")}
    if base_id not in stored or target_id not in stored:
        return _error("Site health snapshot not found.", HTTPStatus.NOT_FOUND)
    try:
        result = compare_health(stored[base_id], stored[target_id], active_suppressions(project),
                                segment.path_prefix if segment else None)
    except ValidationError:
        return _error("These crawls cannot be compared.", HTTPStatus.CONFLICT)
    return _response(_with_segment({"project_id": project.pk, **result}, segment, request.user))


def _suppression_input(request):
    if len(request.body) > 4096:
        raise ValidationError("Too large.")
    data = json.loads(request.body)
    if type(data) is not dict or not {"issue_type", "reason"} <= set(data) <= {"issue_type", "url", "reason"}:
        raise ValidationError("Unexpected fields.")
    url = data.get("url")
    if (type(data["issue_type"]) is not str or type(data["reason"]) is not str
            or (url is not None and (type(url) is not str or len(url) > 2048))):
        raise ValidationError("Unexpected values.")
    return data["issue_type"], url, data["reason"]


@require_http_methods(["GET", "POST"])
def project_site_health_suppressions(request, organization_id, project_id):
    """GET lists suppressions, active first (viewer); POST {issue_type, url?, reason} suppresses (manager)."""
    action = Action.MANAGE_PROJECT if request.method == "POST" else Action.VIEW_PROJECT
    project, error = _authorized_project(request, organization_id, project_id, action)
    if error:
        return error
    if request.method == "POST":
        try:
            issue_type, url, reason = _suppression_input(request)
            item = suppress_issue(project=project, actor=request.user, issue_type=issue_type, url=url, reason=reason)
        except SuppressionConflict:
            return _error("This issue is already suppressed.", HTTPStatus.CONFLICT)
        except PermissionDenied:
            return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
        except (UnicodeError, ValueError, ValidationError):
            return _error("Choose a catalogued issue, an optional page URL in this project and a reason "
                          "of up to 500 characters.", HTTPStatus.BAD_REQUEST)
        return _response({"project_id": project.pk, "suppression": suppression_summary(item, request.user)},
                         HTTPStatus.CREATED)
    rows = list(SiteHealthSuppression.objects.filter(project=project)
                .order_by(F("revoked_at").desc(nulls_first=True), "-created_at", "-id")[:MAX_LISTED + 1])
    return _response({"project_id": project.pk,
                      "suppressions": [suppression_summary(item, request.user) for item in rows[:MAX_LISTED]],
                      "has_more": len(rows) > MAX_LISTED})


@require_POST
def project_site_health_suppression_revoke(request, organization_id, project_id, suppression_id):
    """POST revokes one active suppression of this project (manager); the score includes the issue again."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        item = revoke_suppression(project=project, actor=request.user, suppression_id=suppression_id)
    except SiteHealthSuppression.DoesNotExist:
        return _error("Active suppression not found.", HTTPStatus.NOT_FOUND)
    except PermissionDenied:
        return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
    return _response({"project_id": project.pk, "suppression": suppression_summary(item, request.user)})


def _segment_input(request):
    if len(request.body) > 2048:
        raise ValidationError("Too large.")
    data = json.loads(request.body)
    if type(data) is not dict or set(data) != {"name", "path_prefix"}:
        raise ValidationError("Unexpected fields.")
    if type(data["name"]) is not str or type(data["path_prefix"]) is not str:
        raise ValidationError("Unexpected values.")
    return data["name"], data["path_prefix"]


@require_http_methods(["GET", "POST"])
def project_site_health_segments(request, organization_id, project_id):
    """GET lists saved URL segments (viewer); POST {name, path_prefix} saves one (manager, C01.5a)."""
    action = Action.MANAGE_PROJECT if request.method == "POST" else Action.VIEW_PROJECT
    project, error = _authorized_project(request, organization_id, project_id, action)
    if error:
        return error
    if request.method == "POST":
        try:
            name, path_prefix = _segment_input(request)
            item = create_segment(project=project, actor=request.user, name=name, path_prefix=path_prefix)
        except SegmentConflict:
            return _error("A segment with this path already exists.", HTTPStatus.CONFLICT)
        except PermissionDenied:
            return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
        except (UnicodeError, ValueError, ValidationError):
            return _error("Enter a name of up to 80 characters and a URL path such as /blog, up to 200 characters "
                          f"and at most {MAX_SEGMENTS} segments per project.", HTTPStatus.BAD_REQUEST)
        return _response({"project_id": project.pk, "segment": segment_summary(item, request.user)},
                         HTTPStatus.CREATED)
    rows = SiteHealthSegment.objects.filter(project=project).order_by("path_prefix", "id")[:MAX_SEGMENTS]
    return _response({"project_id": project.pk, "max_segments": MAX_SEGMENTS,
                      "segments": [segment_summary(item, request.user) for item in rows]})


@require_http_methods(["DELETE"])
def project_site_health_segment(request, organization_id, project_id, segment_id):
    """DELETE removes one saved segment of this project (manager); stored snapshots are unchanged."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        delete_segment(project=project, actor=request.user, segment_id=segment_id)
    except SiteHealthSegment.DoesNotExist:
        return _error("Segment not found.", HTTPStatus.NOT_FOUND)
    except PermissionDenied:
        return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
    return _response({"project_id": project.pk, "deleted_segment_id": segment_id})


def _custom_issue_input(request):
    if len(request.body) > 8192:
        raise ValidationError("Too large.")
    data = json.loads(request.body)
    if type(data) is not dict or set(data) != {"name", "severity", "conditions"}:
        raise ValidationError("Unexpected fields.")
    if type(data["name"]) is not str or type(data["severity"]) is not str:
        raise ValidationError("Unexpected values.")
    return data["name"], data["severity"], data["conditions"]


@require_http_methods(["GET", "POST"])
def project_site_health_custom_issues(request, organization_id, project_id):
    """GET lists custom issues (viewer); POST {name, severity, conditions} saves one (manager, C01.5b)."""
    action = Action.MANAGE_PROJECT if request.method == "POST" else Action.VIEW_PROJECT
    project, error = _authorized_project(request, organization_id, project_id, action)
    if error:
        return error
    if request.method == "POST":
        try:
            name, severity, conditions = _custom_issue_input(request)
            item = create_custom_issue(project=project, actor=request.user, name=name, severity=severity,
                                       conditions=conditions)
        except CustomIssueConflict:
            return _error("A custom issue with this name already exists.", HTTPStatus.CONFLICT)
        except PermissionDenied:
            return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
        except (UnicodeError, ValueError, ValidationError):
            return _error("Enter a name of up to 80 characters, a severity and 1 to 10 supported conditions, "
                          f"with at most {MAX_CUSTOM_ISSUES} custom issues per project.", HTTPStatus.BAD_REQUEST)
        return _response({"project_id": project.pk, "custom_issue": custom_issue_summary(item, request.user)},
                         HTTPStatus.CREATED)
    rows = SiteHealthCustomIssue.objects.filter(project=project).order_by("name", "id")[:MAX_CUSTOM_ISSUES]
    return _response({"project_id": project.pk, "max_custom_issues": MAX_CUSTOM_ISSUES, "grammar": grammar(),
                      "custom_issues": [custom_issue_summary(item, request.user) for item in rows]})


@require_http_methods(["DELETE"])
def project_site_health_custom_issue(request, organization_id, project_id, custom_issue_id):
    """DELETE removes one custom issue of this project (manager); the score and snapshots are unchanged."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        delete_custom_issue(project=project, actor=request.user, custom_issue_id=custom_issue_id)
    except SiteHealthCustomIssue.DoesNotExist:
        return _error("Custom issue not found.", HTTPStatus.NOT_FOUND)
    except PermissionDenied:
        return _error("Site health is unavailable.", HTTPStatus.FORBIDDEN)
    return _response({"project_id": project.pk, "deleted_custom_issue_id": custom_issue_id})
