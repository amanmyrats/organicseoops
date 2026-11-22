"""C11.1b2: project HTTP API over the explicit, approval-bound webhook sends in ``send_to_delivery``.

Viewers read the endpoints (host only) and the delivery log and may preview a message. Managers add or disable
endpoints and approve one exact previewed message for one endpoint. The signing secret is returned once, in the
create response; the endpoint address never leaves the endpoint row.

C11.1c2b: the other destination is a repository connected for issues (`github_grant_id`). Only the person who
connected it can send with it (GitHub shows them as the author); the overview says per grant whether it is current
and whether the person asking can send, from the database only.

C11.2d: the third destination is a Jira Cloud project or Trello list (`task_tool_id`). A manager adds one with their
own credentials, which are write-only: never returned, logged or exported. Only that person sends with it.
"""
from http import HTTPStatus
import json

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_http_methods, require_POST

from integrations.repository_models import RepositoryApplication
from tenancy.services import Action, require_project_action

from .findings_api import _error, _project, _response
from .send_to_delivery import (SendAuthority, create_task_tool, create_webhook, delivery_payload, disable_task_tool,
                               disable_webhook, issue_grants, preview, queue_delivery, task_tool_payload, task_tools,
                               webhook_payload)
from .send_to_models import SendToDelivery, SendToWebhook

LOG_LIMIT = 50
DESTINATIONS = ("webhook_id", "github_grant_id", "task_tool_id")
DELIVERY_JOINS = ("webhook", "github_grant__application", "github_grant__consent", "github_grant__actor", "task_tool")
TASK_TOOL_TARGET = frozenset({"site", "project_key", "issue_type_id", "list_id"})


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


def _destination(body, *, required):
    """At most one destination id, a positive integer; `required` means exactly one."""
    chosen = [key for key in DESTINATIONS if key in body]
    if (len(chosen) > 1 or required and not chosen
            or any(type(body[key]) is not int or body[key] < 1 for key in chosen)):
        raise ValidationError("Choose exactly one destination: an endpoint, a repository connected for issues, "
                              "or a Jira or Trello destination." if required else "Choose at most one destination.")
    return {key: body[key] for key in chosen}


@require_http_methods(["GET"])
def project_send_to(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    authority = SendAuthority(project, request.user)
    webhooks = SendToWebhook.objects.filter(project=project).order_by("-pk")
    grants, more_grants = issue_grants(project, authority)
    tools, more_tools = task_tools(project, authority)
    deliveries = list(SendToDelivery.objects.filter(project=project).select_related(*DELIVERY_JOINS)
                      .order_by("-pk")[:LOG_LIMIT + 1])
    return _response({"webhooks": [webhook_payload(row) for row in webhooks],
                      "issues_configured": RepositoryApplication.objects.filter(key="issues").exists(),
                      "issue_grants": grants, "issue_grants_has_more": more_grants,
                      "task_tools": tools, "task_tools_has_more": more_tools,
                      "deliveries": [delivery_payload(row, authority) for row in deliveries[:LOG_LIMIT]],
                      "has_more": len(deliveries) > LOG_LIMIT, "can_manage": authority.can_manage})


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


@sensitive_post_parameters()
@sensitive_variables()
@require_POST
def project_send_to_task_tools(request, organization_id, project_id):
    """Adds a Jira Cloud project or Trello list with the manager's own credentials; nothing is called here."""
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        body = _body(request, {"kind", "name", "credentials"}, TASK_TOOL_TARGET)
        tool = create_task_tool(project=project, actor=request.user, kind=body["kind"], name=body["name"],
                                credentials=body["credentials"], **{key: body[key] for key in TASK_TOOL_TARGET & set(body)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response({"task_tool": task_tool_payload(tool, SendAuthority(project, request.user))}, HTTPStatus.CREATED)


@require_POST
def project_send_to_task_tool_disable(request, organization_id, project_id, task_tool_id):
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        _body(request, set())
        tool = disable_task_tool(project=project, actor=request.user, task_tool_id=task_tool_id)
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Destination not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response({"task_tool": task_tool_payload(tool, SendAuthority(project, request.user))})


@require_POST
def project_send_to_preview(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    try:
        body = _body(request, {"source_type", "source_id"}, set(DESTINATIONS))
        destination = _destination(body, required=False)
    except ValidationError as invalid:
        return _invalid(invalid)
    try:
        # A webhook receives the plain message, so its id is only checked; an issue preview is the rendered issue.
        if "webhook_id" in destination and not SendToWebhook.objects.filter(
                pk=destination["webhook_id"], project=project).exists():
            raise PermissionDenied
        shown = preview(project=project, actor=request.user, source_type=body["source_type"],
                        source_id=body["source_id"], github_grant_id=destination.get("github_grant_id"),
                        task_tool_id=destination.get("task_tool_id"))
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Destination, finding or action not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        return _invalid(invalid)
    return _response(shown)


@require_POST
def project_send_to_deliveries(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id, manage=True)
    if error:
        return error
    try:
        body = _body(request, {"source_type", "source_id", "message_sha256"}, {*DESTINATIONS, "resend_of"})
        destination = _destination(body, required=True)
    except ValidationError as invalid:
        return _invalid(invalid)
    try:
        delivery = queue_delivery(project=project, actor=request.user, source_type=body["source_type"],
            source_id=body["source_id"], message_sha256=body["message_sha256"], resend_of=body.get("resend_of"),
            **destination)
    except (PermissionDenied, ObjectDoesNotExist):
        return _error("Destination, finding or action not found.", HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:
        # Stale preview, disabled endpoint, a non-resendable delivery, someone else's or an expired issues grant.
        return _invalid(invalid, HTTPStatus.CONFLICT)
    delivery = SendToDelivery.objects.select_related(*DELIVERY_JOINS).get(pk=delivery.pk)
    return _response({"delivery": delivery_payload(delivery, SendAuthority(project, request.user))},
                     HTTPStatus.ACCEPTED)
