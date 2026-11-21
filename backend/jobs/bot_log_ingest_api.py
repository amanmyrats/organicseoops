"""CI-15 C15.1c1 ingest credential API: managers list, issue and revoke; the token is returned once at issue."""
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_http_methods, require_POST

from tenancy.services import Action, require_project_action

from .api import _error, _payload, _project, _response
from .bot_log_ingest import DISCLOSURE, MAX_ACTIVE, METHOD, issue_credential, revoke_credential
from .bot_logs import SOURCES
from .models import BotLogIngestCredential


def _summary(credential):
    return {"id": credential.pk, "origin": credential.origin, "source": credential.source,
            "created_at": credential.created_at.isoformat(),
            "revoked_at": credential.revoked_at.isoformat() if credential.revoked_at else None,
            "state": "revoked" if credential.revoked_at else "active"}


def _manager_project(request, organization_id, project_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return None, _error("Project unavailable.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
    except PermissionDenied:
        return None, _error("A project manager role is required for ingest credentials.", HTTPStatus.FORBIDDEN)
    return project, None


@require_http_methods(["GET", "POST"])
def project_bot_log_ingest_credentials(request, organization_id, project_id):
    project, error = _manager_project(request, organization_id, project_id)
    if error:
        return error
    if request.method == "GET":
        if request.GET:
            return _error("No filters are supported.", HTTPStatus.BAD_REQUEST)
        rows = BotLogIngestCredential.objects.filter(project=project).order_by("-created_at", "-pk")[:50]
        return _response({"project_id": project.pk, "method": METHOD, "sources": list(SOURCES),
                          "max_active": MAX_ACTIVE, "credentials": [_summary(row) for row in rows],
                          "disclosure": DISCLOSURE})
    if not ratelimit.consume(request, action="bot_log_ingest_credential", user=request.user):
        return _error("Too many ingest credential requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        if len(request.body) > 1024:
            raise ValidationError("Choose bounded credential fields.")
        body = _payload(request, {"origin", "source", "request_key"}, required=("origin", "source", "request_key"))
        credential, token = issue_credential(project=project, actor=request.user, origin=body["origin"],
                                             source=body["source"], request_key=body["request_key"])
    except PermissionDenied:
        return _error("A current verified origin of this project is required.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error(f"Choose a verified origin, a supported source and a request key; at most {MAX_ACTIVE} "
                      "credentials can be active.", HTTPStatus.CONFLICT)
    payload = {"credential": _summary(credential), "disclosure": DISCLOSURE}
    if token is None:
        payload["token_unavailable"] = "This request was already issued; revoke it and issue a new credential if the token was lost."
        return _response(payload)
    payload["token"] = token
    return _response(payload, HTTPStatus.CREATED)


@require_POST
def project_bot_log_ingest_credential_revoke(request, organization_id, project_id, credential_id):
    project, error = _manager_project(request, organization_id, project_id)
    if error:
        return error
    if not ratelimit.consume(request, action="bot_log_ingest_credential", user=request.user):
        return _error("Too many ingest credential requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    if request.body != b"{}":
        return _error("Send an empty JSON object to revoke.", HTTPStatus.BAD_REQUEST)
    try:
        credential = revoke_credential(project=project, actor=request.user, credential_id=credential_id)
    except PermissionDenied:
        return _error("Ingest credential not found.", HTTPStatus.NOT_FOUND)
    return _response({"credential": _summary(credential)})
