from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.services import Action, require_project_action
from .ai_text_api import _payload, _project
from .models import AIVisibilityPromptSet
from .research_api import _result
from .usage import UsageLimitError
from .visibility_classification import classify_prompt, prompt_classifications
from .visibility_classification_job import classification_proposals, queue_classification_proposal


@require_http_methods(["GET", "POST"])
def project_visibility_prompt_classifications(request, organization_id, project_id, set_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
            action=Action.APPROVE if request.method == "POST" else Action.VIEW_PROJECT)
        if not AIVisibilityPromptSet.objects.filter(project=project, set_id=set_id).exists():
            return _result({"message": "Prompt set unavailable."}, HTTPStatus.NOT_FOUND)
        status = HTTPStatus.OK
        if request.method == "POST":
            if not ratelimit.consume(request, action="intent_review", user=request.user):
                return _result({"message": "Too many human reviews."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _payload(request, {"request_key", "prompt_key", "expected_revision", "intent", "funnel_stage"},
                optional=("note", "source_job_id"))
            created = classify_prompt(project=project, actor=request.user, set_id=set_id, **data)[1]
            status = HTTPStatus.CREATED if created else HTTPStatus.OK
        return _result(prompt_classifications(project=project, actor=request.user, set_id=set_id), status)
    except PermissionDenied:
        return _result({"message": "Current project review role unavailable."}, HTTPStatus.FORBIDDEN)
    except (ValidationError, ValueError, TypeError, UnicodeError, IntegrityError):
        return _result({"message": "Classify an exact prompt of the latest prompt-set revision with a supported intent and funnel stage, from the latest classification."}, HTTPStatus.CONFLICT)


@require_http_methods(["GET", "POST"])
def project_visibility_classification_proposals(request, organization_id, project_id, set_id):
    """GET lists proposal jobs (viewer); POST queues one AI proposal job for the latest revision (launcher)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
            action=Action.LAUNCH_JOB if request.method == "POST" else Action.VIEW_PROJECT)
        if not AIVisibilityPromptSet.objects.filter(project=project, set_id=set_id).exists():
            return _result({"message": "Prompt set unavailable."}, HTTPStatus.NOT_FOUND)
        status = HTTPStatus.OK
        if request.method == "POST":
            if not ratelimit.consume(request, action="ai_text_request", user=request.user):
                return _result({"message": "Too many AI requests."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _payload(request, {"idempotency_key", "prompt_set_id", "ai_processing_permission", "model_id",
                                      "account_id", "max_output_tokens", "max_cost_usd"})
            key = data.pop("idempotency_key")
            if not AIVisibilityPromptSet.objects.filter(pk=data["prompt_set_id"], project=project, set_id=set_id).exists():
                raise ValidationError("Choose a revision of this prompt set.")
            queue_classification_proposal(project=project, actor=request.user, data=data, idempotency_key=key)
            status = HTTPStatus.ACCEPTED
        return _result(classification_proposals(project=project, actor=request.user, set_id=set_id), status)
    except PermissionDenied:
        return _result({"message": "Current project role unavailable."}, HTTPStatus.FORBIDDEN)
    except UsageLimitError as error:
        return _result({"message": "AI allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, ValueError, TypeError, KeyError, UnicodeError, IntegrityError):
        return _result({"message": "Choose the latest prompt-set revision, an eligible structured-output model, a bounded budget and allow AI processing; one proposal runs at a time."}, HTTPStatus.CONFLICT)
