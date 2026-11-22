"""CI-22 C22.1a: private, project-scoped, no-write usage estimate and quota forecast."""
import json
from datetime import date
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET, require_POST

from integrations.google_tokens import _reject_constant, _unique_object
from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .site_health_api import _error, _response
from .usage_forecast import job_estimate, quota_forecast

BODY_LIMIT = 40 * 1024
ESTIMATE_FIELDS = {"handler", "input"}
OPTIONAL_FIELDS = {"config", "repeat"}
SOURCE_FIELDS = {"google_search_console": {"day", "dimensions"}, "google_analytics_4": {"day", "report_kind"}}


def _project(request, organization_id, project_id):
    """Return (project, None) or (None, error response); membership decides 404, roles are checked by the services."""
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return None, _error("Project not found.", HTTPStatus.NOT_FOUND)
    return project, None


@require_POST
def project_usage_estimate(request, organization_id, project_id):
    """POST {handler, input, config?, repeat?: {interval_minutes, occurrences}}: units and fit; writes nothing."""
    project, error = _project(request, organization_id, project_id)
    if error:
        return error
    if not ratelimit.consume(request, action="usage_estimate", user=request.user):
        return _error("Too many estimates.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        if request.content_type != "application/json" or len(request.body) > BODY_LIMIT:
            raise ValidationError("Use bounded estimate JSON.")
        data = json.loads(request.body, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(data) is not dict or not ESTIMATE_FIELDS <= set(data) <= ESTIMATE_FIELDS | OPTIONAL_FIELDS:
            raise ValidationError("Use exact estimate fields.")
        repeat = data.get("repeat")
        if repeat is not None and (type(repeat) is not dict or set(repeat) != {"interval_minutes", "occurrences"}):
            raise ValidationError("Use exact repeat fields.")
        estimate = job_estimate(project=project, actor=request.user, handler=data["handler"],
                                input_snapshot=data["input"], config_snapshot=data.get("config"), repeat=repeat)
    except PermissionDenied:
        return _error("Your project role cannot launch this job.", HTTPStatus.FORBIDDEN)
    except (ValidationError, ValueError, TypeError, UnicodeError, RecursionError):
        return _error("Estimate unavailable: check the job type, input and repeat.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, "estimate": estimate})


@require_POST
def project_source_usage_estimate(request, organization_id, project_id, connection_id):
    """C22.1f: POST {day, dimensions} (Search Console) or {day, report_kind} (GA4) for one source.

    The launch views pick the grant and build the config server-side, so this builds the same input and config with
    the same shared builders and source checks, then sizes it with `job_estimate`; no lock, no job, no write.
    """
    from integrations.ga4_sync import active_ga4_sync_grant, ga4_estimate_request
    from integrations.models import IntegrationConnection
    from integrations.search_console_sync import active_sync_grant, sync_estimate_request

    project, error = _project(request, organization_id, project_id)
    if error:
        return error
    connection = IntegrationConnection.objects.filter(pk=connection_id, project=project).first()
    if connection is None:
        return _error("Source not found.", HTTPStatus.NOT_FOUND)
    try:
        # The sync launch views require MANAGE_PROJECT; `_required_action` alone asks less for Search Console.
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
    except PermissionDenied:
        return _error("Your project role cannot sync this source.", HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action="usage_estimate", user=request.user):
        return _error("Too many estimates.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        if request.content_type != "application/json" or len(request.body) > BODY_LIMIT:
            raise ValidationError("Use bounded estimate JSON.")
        data = json.loads(request.body, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        fields = SOURCE_FIELDS.get(connection.provider)
        if type(data) is not dict or fields is None or set(data) != fields:
            raise ValidationError("Use exact source estimate fields.")
        if connection.provider == "google_search_console":
            grant = active_sync_grant(project=project, connection=connection)
            if grant is None:
                raise ValidationError("Google authorization is unavailable.")
            handler = "sync_search_console"
            job_input, config = sync_estimate_request(project=project, connection=connection, grant=grant,
                                                      day=data["day"], dimensions=data["dimensions"])
        else:
            if type(data["day"]) is not str or date.fromisoformat(data["day"]).isoformat() != data["day"]:
                raise ValidationError("Choose one exact GA4 reporting day.")
            grant = active_ga4_sync_grant(project=project, connection=connection)
            if grant is None:
                raise ValidationError("Analytics grant is unavailable.")
            handler = "sync_ga4_landing"
            job_input, config = ga4_estimate_request(project=project, connection=connection, grant=grant,
                                                     day=date.fromisoformat(data["day"]),
                                                     report_kind=data["report_kind"])
        estimate = job_estimate(project=project, actor=request.user, handler=handler,
                                input_snapshot=job_input, config_snapshot=config)
    except (PermissionDenied, ValidationError, ValueError, TypeError, KeyError, UnicodeError, RecursionError):
        # The role was checked above, so a refusal here is the source state or the request: the launch would refuse.
        return _error("Estimate unavailable: check the source, day and report.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, "connection_id": connection.pk, "estimate": estimate})


@require_GET
def project_usage_forecast(request, organization_id, project_id):
    """GET (no parameters): when each allowance window runs out at the recent burn rate (owner/admin)."""
    project, error = _project(request, organization_id, project_id)
    if error:
        return error
    if request.GET:
        return _error("This read takes no parameters.", HTTPStatus.BAD_REQUEST)
    try:
        forecast = quota_forecast(project=project, actor=request.user)
    except PermissionDenied:
        return _error("Usage forecast needs an owner or admin role.", HTTPStatus.FORBIDDEN)
    return _response({"project_id": project.pk, "forecast": forecast})
