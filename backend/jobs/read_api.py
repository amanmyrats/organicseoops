"""CI-26 C26.1a project read API.

Manager API (session, owner/admin): `GET/POST …/projects/<id>/read-tokens/` lists and issues tokens (the token is
returned once at issue), `POST …/read-tokens/<id>/revoke/` revokes one.

Read API (bearer only): `GET /api/read/v1/<resource>` with `Authorization: Bearer osr1_…`. A session, cookie or query
token is never used: a logged-in browser without a valid bearer gets the same 401 as anyone else. The token alone
names the project, so no organization or project id is in the path. `RESOURCES` is an explicit table; each entry is
a GET-only read of stored data that never builds a snapshot and never calls a provider. Reused views run as the
token's creator after `authenticate` re-checked the creator's role and billable access, and they re-check
`VIEW_PROJECT` and the project scope themselves. Unknown query keys are refused.
"""
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from tenancy.services import Action, require_project_action

from integrations.models import IntegrationConnection
from integrations.search_console_performance import project_search_performance

from .action_api import project_actions
from .api import _error, _payload, _project, _response
from .crawl_statistics import project_crawl_statistics
from .models import ProjectReadToken
from .rank_tracking_api import project_rank_tracking, project_rank_tracking_history, project_rank_tracking_metrics
from .read_tokens import (DISCLOSURE, MAX_ACTIVE, MAX_DAYS, METHOD, authenticate, issue_token, revoke_token,
                          token_state)
from .site_health_api import project_site_health, project_site_health_compare, project_site_health_detail

API_VERSION = "project-read-api-v1"
RATE_ACTION = "project_read_api"
MANAGE_RATE_ACTION = "project_read_token"

# resource name -> (reused GET view or None for the built-in project summary, allowed query keys, path).
# C26.1b: each added view was checked to read stored rows only (no snapshot build, job, write or provider call).
# Their POST branches are unreachable: `read_resource` is GET-only, MCP tool calls (C26.1c) build a fresh GET request,
# and `serve_resource` refuses any other method.
RESOURCES = {
    "project": (None, frozenset(), "/api/read/v1/project/"),
    "site-health": (project_site_health, frozenset({"segment"}), "/api/read/v1/site-health/"),
    "site-health-detail": (project_site_health_detail, frozenset({"segment"}),
                           "/api/read/v1/site-health/<crawl_run_id>/"),
    "site-health-compare": (project_site_health_compare, frozenset({"base", "target", "segment"}),
                            "/api/read/v1/site-health/compare/"),
    "rank-tracking": (project_rank_tracking, frozenset(), "/api/read/v1/rank-tracking/"),
    "rank-tracking-metrics": (project_rank_tracking_metrics, frozenset({"tag", "device"}),
                              "/api/read/v1/rank-tracking/metrics/"),
    "rank-tracking-history": (project_rank_tracking_history, frozenset({"keyword_id"}),
                              "/api/read/v1/rank-tracking/history/"),
    "actions": (project_actions, frozenset(), "/api/read/v1/actions/"),
    "crawl-statistics": (project_crawl_statistics, frozenset({"crawl"}), "/api/read/v1/crawl-statistics/"),
    "search-performance": (project_search_performance, frozenset({"days"}),
                           "/api/read/v1/search-performance/<connection_id>/"),
}


def _summary(row, viewer, now):
    return {"id": row.pk, "name": row.name, "created_at": row.created_at.isoformat(),
            "expires_at": row.expires_at.isoformat(),
            "last_used_at": row.last_used_at.isoformat() if row.last_used_at else None,
            "revoked_at": row.revoked_at.isoformat() if row.revoked_at else None,
            "state": token_state(row, now), "creator": "you" if row.creator_id == viewer.pk else "another_member"}


def _manager_project(request, organization_id, project_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return None, _error("Project unavailable.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.CREATE_EXTERNAL_SHARE)
    except PermissionDenied:
        return None, _error("An owner or admin role is required for read tokens.", HTTPStatus.FORBIDDEN)
    return project, None


@require_http_methods(["GET", "POST"])
def project_read_tokens(request, organization_id, project_id):
    project, error = _manager_project(request, organization_id, project_id)
    if error:
        return error
    if request.method == "GET":
        if request.GET:
            return _error("No filters are supported.", HTTPStatus.BAD_REQUEST)
        now = timezone.now()
        rows = ProjectReadToken.objects.filter(project=project).order_by("-created_at", "-pk")[:50]
        return _response({"project_id": project.pk, "method": METHOD, "api_version": API_VERSION,
                          "max_active": MAX_ACTIVE, "max_days": MAX_DAYS,
                          "resources": [path for _view, _keys, path in RESOURCES.values()],
                          "tokens": [_summary(row, request.user, now) for row in rows], "disclosure": DISCLOSURE})
    if not ratelimit.consume(request, action=MANAGE_RATE_ACTION, user=request.user):
        return _error("Too many read token requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        if len(request.body) > 1024:
            raise ValidationError("Choose bounded token fields.")
        body = _payload(request, {"name", "expires_days", "request_key"},
                        required=("name", "expires_days", "request_key"))
        row, token = issue_token(project=project, actor=request.user, name=body["name"],
                                 expires_days=body["expires_days"], request_key=body["request_key"],
                                 request_id=getattr(request, "request_id", ""))
    except PermissionDenied:
        return _error("Read tokens need an owner or admin role and current plan access.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error(f"Name the token (1–80 characters), choose 1–{MAX_DAYS} days and a request key; at most "
                      f"{MAX_ACTIVE} tokens can be active.", HTTPStatus.CONFLICT)
    payload = {"token_row": _summary(row, request.user, timezone.now()), "disclosure": DISCLOSURE}
    if token is None:
        payload["token_unavailable"] = "This request was already issued; revoke it and issue a new token if it was lost."
        return _response(payload)
    payload["token"] = token
    return _response(payload, HTTPStatus.CREATED)


@require_POST
def project_read_token_revoke(request, organization_id, project_id, token_id):
    project, error = _manager_project(request, organization_id, project_id)
    if error:
        return error
    if not ratelimit.consume(request, action=MANAGE_RATE_ACTION, user=request.user):
        return _error("Too many read token requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    if request.body != b"{}":
        return _error("Send an empty JSON object to revoke.", HTTPStatus.BAD_REQUEST)
    try:
        row = revoke_token(project=project, actor=request.user, token_id=token_id,
                           request_id=getattr(request, "request_id", ""))
    except PermissionDenied:
        return _error("Read token not found.", HTTPStatus.NOT_FOUND)
    return _response({"token_row": _summary(row, request.user, timezone.now())})


def _read_response(payload, status):
    response = JsonResponse(payload, status=status)
    response["Cache-Control"] = "private, no-store"
    response["Referrer-Policy"] = "no-referrer"
    if status == HTTPStatus.UNAUTHORIZED:
        response["WWW-Authenticate"] = 'Bearer realm="organicseoops-read"'
    return response


def _read_error(code, status):
    return _read_response({"errors": [{"code": code}]}, status)


def bearer_token_row(request):
    """(token row, None) for a valid bearer within the rate limit, else (None, the 401/429 response).

    Shared by the REST read API and the C26.1c MCP endpoint, one rate budget per token for both.
    """
    header = request.headers.get("Authorization", "")
    try:
        # One indistinguishable denial for a missing, malformed, unknown, expired, revoked or no-longer-authorized
        # token; the session user of a logged-in browser is never consulted.
        row = authenticate(header[len("Bearer "):] if header.startswith("Bearer ") else None)
    except PermissionDenied:
        return None, _read_error("token_unavailable", HTTPStatus.UNAUTHORIZED)
    if not ratelimit.consume(request, action=RATE_ACTION, key=f"read-token:{row.pk}"):
        return None, _read_error("rate_limited", HTTPStatus.TOO_MANY_REQUESTS)
    return row, None


@require_GET
def read_resource(request, resource, **kwargs):
    row, error = bearer_token_row(request)
    if error:
        return error
    return serve_resource(request, row, resource, **kwargs)


def serve_resource(request, row, resource, **kwargs):
    """One `RESOURCES` read for an authenticated token row. `request` must be a GET request (C26.1c builds a fresh
    one per tool call), so the reused views' POST branches are never reached."""
    if request.method != "GET":
        raise PermissionDenied("Read resources are GET-only.")
    view, allowed, _path = RESOURCES[resource]
    if set(request.GET) - allowed:
        return _read_error("unsupported_query_parameter", HTTPStatus.BAD_REQUEST)
    project = row.project
    if view is None:
        # C26.1b: the Search Console sources name the `<connection_id>` of the search-performance resource; only the
        # id, property and state, never capabilities, grants or credential references.
        sources = IntegrationConnection.objects.filter(project=project, provider="google_search_console").order_by("pk")
        return _read_response({"api_version": API_VERSION, "project_id": project.pk, "name": project.name,
                               "canonical_origin": project.canonical_origin,
                               "token": {"id": row.pk, "name": row.name, "expires_at": row.expires_at.isoformat()},
                               "search_console_sources": [{"connection_id": item.pk,
                                                           "property": item.external_property_id,
                                                           "state": item.state} for item in sources[:20]],
                               "resources": [path for _view, _keys, path in RESOURCES.values()]}, HTTPStatus.OK)
    request.user = row.creator  # the reused view re-checks VIEW_PROJECT and the project scope for this user
    response = view(request, organization_id=project.organization_id, project_id=project.pk, **kwargs)
    response["Cache-Control"] = "private, no-store"  # reused views come with different response helpers
    response["Referrer-Policy"] = "no-referrer"
    return response
