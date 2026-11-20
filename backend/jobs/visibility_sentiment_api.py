from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.services import Action, require_project_action
from .ai_text_api import _payload, _project
from .models import JobRun
from .research_api import _result
from .usage import UsageLimitError
from .visibility_collection import HANDLER
from .visibility_sentiment import answer_sentiments, review_sentiment
from .visibility_sentiment_job import queue_sentiment_proposal, sentiment_proposals


@require_http_methods(["GET", "POST"])
def project_visibility_sentiment(request, organization_id, project_id, job_id):
    """GET: a sample's aspect-sentiment reviews (viewer). POST: a person's review or correction (approver)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
            action=Action.APPROVE if request.method == "POST" else Action.VIEW_PROJECT)
        if not JobRun.objects.filter(pk=job_id, project=project, handler=HANDLER).exists():
            return _result({"message": "Sample unavailable."}, HTTPStatus.NOT_FOUND)
        status = HTTPStatus.OK
        if request.method == "POST":
            if not ratelimit.consume(request, action="intent_review", user=request.user):
                return _result({"message": "Too many human reviews."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _payload(request, {"request_key", "expected_revision", "rows"}, optional=("note", "source_job_id"),
                            max_bytes=16384)
            created = review_sentiment(project=project, actor=request.user, job_id=job_id, **data)[1]
            status = HTTPStatus.CREATED if created else HTTPStatus.OK
        return _result(answer_sentiments(project=project, actor=request.user, job_id=job_id), status)
    except PermissionDenied:
        return _result({"message": "Current project review role unavailable."}, HTTPStatus.FORBIDDEN)
    except (ValidationError, ValueError, TypeError, UnicodeError, IntegrityError):
        return _result({"message": "Review exact answer spans with a supported aspect, polarity and entity, one row per "
                                   "aspect and entity, from the latest sentiment review of a collected answer."},
                       HTTPStatus.CONFLICT)


@require_http_methods(["GET", "POST"])
def project_visibility_sentiment_proposals(request, organization_id, project_id, job_id):
    """GET lists a sample's AI sentiment proposal jobs (viewer); POST queues one (launcher)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
            action=Action.LAUNCH_JOB if request.method == "POST" else Action.VIEW_PROJECT)
        if not JobRun.objects.filter(pk=job_id, project=project, handler=HANDLER).exists():
            return _result({"message": "Sample unavailable."}, HTTPStatus.NOT_FOUND)
        status = HTTPStatus.OK
        if request.method == "POST":
            if not ratelimit.consume(request, action="ai_text_request", user=request.user):
                return _result({"message": "Too many AI requests."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _payload(request, {"idempotency_key", "ai_processing_permission", "model_id", "account_id",
                                      "max_output_tokens", "max_cost_usd"})
            key = data.pop("idempotency_key")
            queue_sentiment_proposal(project=project, actor=request.user, data={**data, "sample_job_id": job_id},
                                     idempotency_key=key)
            status = HTTPStatus.ACCEPTED
        return _result(sentiment_proposals(project=project, actor=request.user, job_id=job_id), status)
    except PermissionDenied:
        return _result({"message": "Current project role unavailable."}, HTTPStatus.FORBIDDEN)
    except UsageLimitError as error:
        return _result({"message": "AI allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, ValueError, TypeError, KeyError, UnicodeError, IntegrityError):
        return _result({"message": "Choose a collected answer, an eligible structured-output model, a bounded budget "
                                   "and allow AI processing; one proposal runs at a time."}, HTTPStatus.CONFLICT)
