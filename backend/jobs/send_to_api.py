"""C11.1b2: project HTTP API over the explicit, approval-bound webhook sends in ``send_to_delivery``.

Viewers read the endpoints (host only) and the delivery log and may preview a message. Managers add or disable
endpoints and approve one exact previewed message for one endpoint. The signing secret is returned once, in the
create response; the endpoint address never leaves the endpoint row.
"""
from http import HTTPStatus
import json

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.views.decorators.http import require_http_methods, require_POST

from tenancy.services import Action, require_project_action

from .findings_api import _error, _project, _response
from .send_to_delivery import (create_webhook, delivery_payload, disable_webhook, preview, queue_delivery,
                               webhook_payload)
from .send_to_models import SendToDelivery, SendToWebhook

LOG_LIMIT = 50


def _access(request, organization_id, project_id, *, manage=False):
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return None, _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user,
                               action=Action.MANAGE_PROJECT if manage else Action.VIEW_PROJECT)
    except PermissionDenied:
        return None, _error("Only project managers can change send-to endpoints or send messages." if manage
                            else "Send-to is unavailable.", HTTPStatus.FORBIDDEN)
    if manage and not ratelimit.consume(request, action="send_to", user=request.user):
        return None, _error("Too many send-to requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    return project, None


def _body(request, required, optional=frozenset()):
    if len(request.body) > 4096:
        raise ValidationError("Send a bounded request.")
    try:
        data = json.loads(request.body or b"{}")
    except (UnicodeError, ValueError):
        raise ValidationError("Send a valid JSON request.") from None
    if type(data) is not dict or not required <= set(data) <= required | optional:
        raise ValidationError("Send exactly the expected fields.")
    return data


def _invalid(error, status=HTTPStatus.BAD_REQUEST):
    """Service and model-validation messages are platform-written and never echo the input; the first is shown."""
    return _error(error.messages[0] if error.messages else "Invalid request.", status)


def _can_manage(project, user):
    try:
        require_project_action(project=project, user=user, action=Action.MANAGE_PROJECT)
    except PermissionDenied:
        return False
    return True


@require_http_methods(["GET"])
def project_send_to(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    webhooks = SendToWebhook.objects.filter(project=project).order_by("-pk")
    deliveries = list(SendToDelivery.objects.filter(project=project).select_related("webhook")
                      .order_by("-pk")[:LOG_LIMIT + 1])
    return _response({"webhooks": [webhook_payload(row) for row in webhooks],
                      "deliveries": [delivery_payload(row) for row in deliveries[:LOG_LIMIT]],
                      "has_more": len(deliveries) > LOG_LIMIT, "can_manage": _can_manage(project, request.user)})


@require_POST
def project_send_to_webhooks(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        body = _body(request, {"name", "url"})
        webhook, secret = create_webhook(project=project, actor=request.user, name=body["name"], url=body["url"])
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response({"webhook": webhook_payload(webhook), "secret": secret,
                      "secret_notice": "Copy this signing secret now; it is not shown again."}, HTTPStatus.CREATED)


@require_POST
def project_send_to_webhook_disable(request, organization_id, project_id, webhook_id):
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        _body(request, set())
        webhook = disable_webhook(project=project, actor=request.user, webhook_id=webhook_id)
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Endpoint not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response({"webhook": webhook_payload(webhook)})


@require_POST
def project_send_to_preview(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    try:
        body = _body(request, {"source_type", "source_id"})
        shown = preview(project=project, actor=request.user, source_type=body["source_type"],
                        source_id=body["source_id"])
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Finding or action not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response(shown)


@require_POST
def project_send_to_deliveries(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        body = _body(request, {"source_type", "source_id", "webhook_id", "message_sha256"}, {"resend_of"})
    except ValidationError as invalid:
        return _invalid(invalid)
    try:
        delivery = queue_delivery(project=project, actor=request.user, source_type=body["source_type"],
            source_id=body["source_id"], webhook_id=body["webhook_id"], message_sha256=body["message_sha256"],
            resend_of=body.get("resend_of"))
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Endpoint, finding or action not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # stale preview, disabled endpoint or a non-resendable delivery
        return _invalid(invalid, HTTPStatus.CONFLICT)
    delivery = SendToDelivery.objects.select_related("webhook").get(pk=delivery.pk)
    return _response({"delivery": delivery_payload(delivery)}, HTTPStatus.ACCEPTED)
