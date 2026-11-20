from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.services import Action, require_project_action
from .ai_text_api import _payload, _project
from .brand_profile_job import brand_profile_proposals, queue_brand_profile_proposal
from .research_api import _result
from .usage import UsageLimitError


@require_http_methods(["GET", "POST"])
def project_brand_profile_proposals(request, organization_id, project_id):
    """GET lists a project's AI brand-profile proposal jobs (viewer); POST queues one (launcher)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
            action=Action.LAUNCH_JOB if request.method == "POST" else Action.VIEW_PROJECT)
        status = HTTPStatus.OK
        if request.method == "POST":
            if not ratelimit.consume(request, action="ai_text_request", user=request.user):
                return _result({"message": "Too many AI requests."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _payload(request, {"idempotency_key", "crawl_job_id", "ai_processing_permission", "model_id",
                                      "account_id", "max_output_tokens", "max_cost_usd"})
            key = data.pop("idempotency_key")
            queue_brand_profile_proposal(project=project, actor=request.user, data=data, idempotency_key=key)
            status = HTTPStatus.ACCEPTED
        return _result(brand_profile_proposals(project=project, actor=request.user), status)
    except PermissionDenied:
        return _result({"message": "Current project role unavailable."}, HTTPStatus.FORBIDDEN)
    except UsageLimitError as error:
        return _result({"message": "AI allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, ValueError, TypeError, KeyError, UnicodeError, IntegrityError):
        return _result({"message": "Choose a finished crawl of this project with page text, an eligible structured-output "
                                   "model, a bounded budget and allow AI processing; one proposal runs at a time."},
                       HTTPStatus.CONFLICT)
