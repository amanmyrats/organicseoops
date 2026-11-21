"""CI-22 C22.1a: private, project-scoped, no-write usage estimate and quota forecast."""
import json
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET, require_POST

from integrations.google_tokens import _reject_constant, _unique_object
from tenancy.models import Project

from .site_health_api import _error, _response
from .usage_forecast import job_estimate, quota_forecast

BODY_LIMIT = 40 * 1024
ESTIMATE_FIELDS = {"handler", "input"}
OPTIONAL_FIELDS = {"config", "repeat"}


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
