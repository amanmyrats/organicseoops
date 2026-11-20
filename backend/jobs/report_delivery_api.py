"""CI-10 C10.3b: project HTTP API over the approval-bound report emails in ``report_delivery``.

Any project member reads the delivery log (never the message body; the external address only for owners/admins).
Owners/admins preview one exact message and approve its sha256 for one address, or re-send a failed or unknown one
as the next attempt. The address travels only in POST bodies, never in a query string.
"""
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.views.decorators.http import require_http_methods, require_POST

from tenancy.services import Action, require_project_action

from .findings_api import _error, _response
from .report_api import _access
from .report_delivery import DELIVERY_METHOD, _enabled, preview, queue_delivery
from .report_delivery_models import ProjectReportEmailDelivery
from .send_to_api import _body

LOG_LIMIT = 50
DISCLOSURE = ("An approved report email leaves your organization. The recipient can forward it and a sent email "
              "cannot be recalled.")
NOT_FOUND = "Report document unavailable for email delivery."


def _can_send(project, user):
    try:
        require_project_action(project=project, user=user, action=Action.CREATE_EXTERNAL_SHARE)
    except PermissionDenied:
        return False
    return True


def _sender_access(request, organization_id, project_id, *, action):
    """Project member first (401/404), then owner/admin (403), then the write budget (429)."""
    project, error = _access(request, organization_id, project_id)
    if error:
        return None, error
    if not _can_send(project, request.user):
        return None, _error("Only organization owners and admins can send report emails.", HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action=action, user=request.user):
        return None, _error("Too many report email requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    return project, None


def _invalid(error):
    """Kernel and body messages are platform-written and never echo the input; the first is shown."""
    return _error(error.messages[0] if error.messages else "Invalid request.", HTTPStatus.CONFLICT)


def _summary(row, *, user, show_recipient, retried):
    return {"id": row.pk, "document_id": row.document_id, "language": row.language, "subject": row.subject,
            # The digest binds the address, so it would let a viewer confirm a guessed one: owners/admins only.
            "recipient": row.recipient if show_recipient else None,
            "message_sha256": row.message_sha256 if show_recipient else None,
            "attempt": row.attempt, "retry_of": row.retry_of, "state": row.state,
            "error_category": row.error_category, "approved_by": "you" if row.actor_id == user.pk else "another_member",
            "created_at": row.created_at.isoformat(), "sent_at": row.sent_at.isoformat() if row.sent_at else None,
            "completed_at": row.completed_at.isoformat() if row.completed_at else None,
            "can_resend": show_recipient and row.state in ProjectReportEmailDelivery.RESENDABLE and row.pk not in retried}


def _retried(project, ids):
    return set(ProjectReportEmailDelivery.objects.filter(project=project, retry_of__in=ids)
               .values_list("retry_of", flat=True))


@require_http_methods(["GET", "POST"])
def project_report_deliveries(request, organization_id, project_id):
    if request.method == "GET":
        project, error = _access(request, organization_id, project_id)
        if error:
            return error
        can_send = _can_send(project, request.user)
        rows = list(ProjectReportEmailDelivery.objects.filter(project=project).order_by("-pk")[:LOG_LIMIT + 1])
        retried = _retried(project, [row.pk for row in rows[:LOG_LIMIT]])
        return _response({"method": DELIVERY_METHOD, "enabled": _enabled(), "can_send": can_send,
                          "deliveries": [_summary(row, user=request.user, show_recipient=can_send, retried=retried)
                                         for row in rows[:LOG_LIMIT]],
                          "has_more": len(rows) > LOG_LIMIT, "disclosure": DISCLOSURE})
    project, error = _sender_access(request, organization_id, project_id, action="report_share_create")
    if error:
        return error
    try:
        body = _body(request, {"document_id", "recipient", "language", "message_sha256",
                               "acknowledge_external_delivery"}, {"resend_of"})
        delivery = queue_delivery(project=project, actor=request.user, document_id=body["document_id"],
            recipient=body["recipient"], language=body["language"], message_sha256=body["message_sha256"],
            acknowledge_external_delivery=body["acknowledge_external_delivery"], resend_of=body.get("resend_of"),
            request_id=getattr(request, "request_id", ""))
    except (PermissionDenied, ObjectDoesNotExist):
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # stale preview, disabled platform, suppressed address, cap, not resendable
        return _invalid(invalid)
    return _response({"delivery": _summary(delivery, user=request.user, show_recipient=True,
                                           retried=_retried(project, [delivery.pk])),
                      "disclosure": DISCLOSURE}, HTTPStatus.ACCEPTED)


@require_POST
def project_report_delivery_preview(request, organization_id, project_id):
    project, error = _sender_access(request, organization_id, project_id, action="report_email_preview")
    if error:
        return error
    try:
        body = _body(request, {"document_id", "recipient", "language"})
        shown = preview(project=project, actor=request.user, document_id=body["document_id"],
                        recipient=body["recipient"], language=body["language"])
    except (PermissionDenied, ObjectDoesNotExist):
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response(shown)
