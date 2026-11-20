"""CI-10 C10.3c3: project HTTP API over the checked, person-approved report summaries (`report_summary.py`) and their
AI draft jobs (`report_summary_job.py`).

Any project member reads the summaries (sentences with their section labels, state, refused-sentence counts) and the
draft jobs; people are shown only as "you" or "another_member". Owners/admins queue a draft and approve or reject the
exact shown draft, or withdraw an approved summary, by its `sentences_sha256`. Nothing here sends anything: an
approved summary only joins a report email that a person previews and approves separately (`report_delivery_api.py`).
"""
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods, require_POST

from .findings_api import _error, _response
from .models import JobRun
from .report_api import _access
from .report_delivery import kind_label
from .report_delivery_api import _can_send
from .report_summary import SUMMARY_METHOD, review_summary
from .report_summary_job import HANDLER, METHOD, RULES, queue_report_summary
from .report_summary_models import ProjectReportSummary
from .send_to_api import _body
from .usage import UsageLimitError

LOG_LIMIT = 50
NOT_FOUND = "Report summary unavailable."
QUEUE_FIELDS = {"idempotency_key", "document_id", "language", "ai_processing_permission", "model_id", "account_id",
                "max_output_tokens", "max_cost_usd"}
CODE_MESSAGES = {
    "summary_open": "This report already has an open summary in that language; approve, reject or withdraw it first.",
    "summary_in_flight": "A summary draft for this report and language is already running.",
}


def _who(user_id, user):
    return None if user_id is None else "you" if user_id == user.pk else "another_member"


def _reviewer_access(request, organization_id, project_id, *, action):
    """Project member first (401/404), then owner/admin (403), then the write budget (429)."""
    project, error = _access(request, organization_id, project_id)
    if error:
        return None, error
    if not _can_send(project, request.user):
        return None, _error("Only organization owners and admins can draft or review report summaries.",
                            HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action=action, user=request.user):
        return None, _error("Too many report summary requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    return project, None


def _invalid(error):
    """Kernel messages are platform-written and never echo the input; a bare code gets its sentence."""
    code = getattr(error, "code", None)
    message = CODE_MESSAGES.get(code) or (error.messages[0] if error.messages else "Invalid request.")
    return _response({"errors": [{"message": message, "code": code if code in CODE_MESSAGES else None}]},
                     HTTPStatus.CONFLICT)


def _sentences(row):
    widgets = row.document.widgets if type(row.document.widgets) is list else []
    shown = []
    for sentence in row.sentences if type(row.sentences) is list else []:
        position = sentence.get("widget") if type(sentence) is dict else None
        widget = widgets[position - 1] if type(position) is int and 1 <= position <= len(widgets) else None
        label = kind_label(widget, row.language) if type(widget) is dict and type(widget.get("kind")) is str else "-"
        shown.append({"widget": position, "section_label": label,
                      "text": sentence.get("text") if type(sentence) is dict else None})
    return shown


def _summary(row, *, user):
    return {"id": row.pk, "document_id": row.document_id, "language": row.language, "state": row.state,
            "sentences": _sentences(row), "sentences_sha256": row.sentences_sha256, "dropped": row.dropped,
            "reviewed_by": _who(row.reviewed_by_id, user),
            "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
            "withdrawn_by": _who(row.withdrawn_by_id, user),
            "withdrawn_at": row.withdrawn_at.isoformat() if row.withdrawn_at else None,
            "created_at": row.created_at.isoformat()}


def _draft(job, *, user):
    """A draft job without its model, account, budget or prompt."""
    return {"id": job.pk, "document_id": job.input_snapshot.get("document_id"),
            "language": job.input_snapshot.get("language"), "status": job.status,
            "error_category": job.error_category or job.dispatch_error,
            "summary_id": job.output.get("summary_id") if type(job.output) is dict else None,
            "requested_by": _who(job.actor_id, user), "created_at": job.created_at.isoformat()}


@require_http_methods(["GET", "POST"])
def project_report_summaries(request, organization_id, project_id):
    if request.method == "GET":
        project, error = _access(request, organization_id, project_id)
        if error:
            return error
        rows = list(ProjectReportSummary.objects.filter(project=project).select_related("document")
                    .order_by("-pk")[:LOG_LIMIT + 1])
        jobs = list(JobRun.objects.filter(project=project, handler=HANDLER).order_by("-pk")[:LOG_LIMIT + 1])
        return _response({"method": SUMMARY_METHOD, "draft_method": METHOD,
                          "can_review": _can_send(project, request.user), "rules": list(RULES),
                          "summaries": [_summary(row, user=request.user) for row in rows[:LOG_LIMIT]],
                          "has_more": len(rows) > LOG_LIMIT,
                          "drafts": [_draft(job, user=request.user) for job in jobs[:LOG_LIMIT]],
                          "drafts_has_more": len(jobs) > LOG_LIMIT})
    project, error = _reviewer_access(request, organization_id, project_id, action="ai_text_request")
    if error:
        return error
    try:
        data = _body(request, QUEUE_FIELDS)
        key = data.pop("idempotency_key")
        if type(key) is not str or not 1 <= len(key) <= 64 or "\x00" in key:  # PostgreSQL text cannot hold NUL
            raise ValidationError("A bounded idempotency key is required.")
        job = queue_report_summary(project=project, actor=request.user, data=data, idempotency_key=key)
    except (PermissionDenied, ObjectDoesNotExist):  # the role was checked above, so this is billing loss
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except UsageLimitError as limited:
        return _response({"errors": [{"message": "AI allowance unavailable.", "code": limited.category}]},
                         HTTPStatus.TOO_MANY_REQUESTS)
    except ValidationError as invalid:  # bad input, no usable model, foreign document, open or running summary
        return _invalid(invalid)
    except (ValueError, TypeError, KeyError, IntegrityError):
        return _invalid(ValidationError("Choose a report of this project, English or Turkish, an eligible "
                                        "structured-output model and a bounded budget, and allow AI processing."))
    return _response({"draft": _draft(job, user=request.user), "rules": list(RULES)}, HTTPStatus.ACCEPTED)


@require_POST
def project_report_summary_review(request, organization_id, project_id, summary_id):
    project, error = _reviewer_access(request, organization_id, project_id, action="report_summary_review")
    if error:
        return error
    try:
        body = _body(request, {"decision", "sentences_sha256"})
        if type(body["decision"]) is not str:
            raise ValidationError("Review the summary as it was shown.")
        summary = review_summary(project=project, actor=request.user, summary_id=summary_id,
                                 decision=body["decision"], sentences_sha256=body["sentences_sha256"])
    except (PermissionDenied, ObjectDoesNotExist):  # another project's summary or billing loss: never which
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # stale digest, already reviewed, bad decision
        return _invalid(invalid)
    return _response({"summary": _summary(summary, user=request.user)})
