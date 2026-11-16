"""Private WordPress connection, preview, publication and reconciliation endpoints; credentials never return."""
from http import HTTPStatus
import json
import re

from allauth.core import ratelimit
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from integrations.oauth_views import _project, _response
from jobs.models import ContentRevision
from tenancy.models import ProjectOriginVerification
from tenancy.services import Action, _recent_authentication, project_has_origin, require_project_action
from .models import WordPressConnection, WordPressPublication
from .wordpress import (REMOTE_REMOVAL, approved_revision, change_mode, connect, disconnect, preview,
                        publication_payload, queue_publication, reconcile)
from .wordpress_transport import WordPressError


def _body(request, fields, *, limit=2048):
    if request.content_type != "application/json" or len(request.body) > limit:
        raise ValidationError("Use a bounded JSON request.")
    try:
        value = json.loads(request.body)
    except (ValueError, UnicodeError):
        raise ValidationError("Use valid JSON.") from None
    if type(value) is not dict or set(value) != fields:
        raise ValidationError("Check request fields.")
    return value


def _allowed(project, user, action):
    try:
        require_project_action(project=project, user=user, action=action)
        return True
    except PermissionDenied:
        return False


def _connection(row):
    return {"id": row.pk, "site_url": row.site_url, "username": row.username, "wordpress_user_id": row.wordpress_user_id,
        "roles": row.roles, "can_publish": row.can_publish, "mode": row.mode, "state": row.state, "revision": row.revision,
        "verified_at": row.verified_at.isoformat(), "disconnected_at": row.disconnected_at.isoformat() if row.disconnected_at else None,
        "disconnect_evidence": row.disconnect_evidence or None}


def _approved(project):
    rows = []
    for revision in ContentRevision.objects.filter(project=project, state="approved").order_by("-pk")[:60]:
        try:
            approved_revision(project, revision.pk)
        except (ValidationError, PermissionDenied):
            continue
        rows.append({"id": revision.pk, "item_id": revision.item_id, "revision": revision.revision, "title": revision.title,
            "kind": revision.kind, "approved_at": revision.approved_at.isoformat()})
        if len(rows) == 20:
            break
    return rows


@require_GET
def wordpress_overview(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        before = request.GET.get("before")
        if set(request.GET) - {"before"} or before is not None and not re.fullmatch(r"[1-9][0-9]{0,18}", before):
            raise ValidationError("Choose a valid history cursor.")
        publications = WordPressPublication.objects.filter(project=project, organization_id=organization_id).select_related(
            "connection", "content_revision")
        if before:
            publications = publications.filter(pk__lt=int(before))
        rows = list(publications.order_by("-pk")[:21])
        active = WordPressConnection.objects.filter(project=project, state="active").first()
        verified = [origin for origin in ProjectOriginVerification.objects.filter(organization_id=organization_id, project=project,
            state=ProjectOriginVerification.State.VERIFIED, revoked_at__isnull=True).order_by("origin").values_list("origin", flat=True)[:20]
            if project_has_origin(project, origin)]
        return _response({"project_id": project.pk, "enabled": settings.WORDPRESS_PUBLISHING_ENABLED,
            "can_manage": _allowed(project, request.user, Action.MANAGE_PROJECT),
            "can_approve": _allowed(project, request.user, Action.APPROVE), "verified_origins": verified,
            "remote_access_removal": REMOTE_REMOVAL, "connection": _connection(active) if active else None,
            "previous_connections": [_connection(row) for row in WordPressConnection.objects.filter(
                project=project, state="disconnected").order_by("-pk")[:5]],
            "approved_revisions": _approved(project),
            "publications": [publication_payload(row) for row in rows[:20]],
            "next_before": rows[19].pk if len(rows) > 20 else None})
    except PermissionDenied:
        return _response({"error": "Current project access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Choose a valid history cursor."}, HTTPStatus.BAD_REQUEST)


@require_POST
@sensitive_post_parameters()
@sensitive_variables("body")
def wordpress_connect(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="wordpress_connect", user=request.user):
            return _response({"error": "Too many connection attempts."}, HTTPStatus.TOO_MANY_REQUESTS)
        _recent_authentication(request, request.user)
        body = _body(request, {"site_url", "username", "application_password", "mode"})
        connection = connect(project=project, actor=request.user, site_url=body["site_url"], username=body["username"],
            password=body["application_password"], mode=body["mode"])
        return _response({"project_id": project.pk, "connection": _connection(connection)}, HTTPStatus.CREATED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reauthenticate with current manager access, and verify ownership of this site's origin first."},
            HTTPStatus.FORBIDDEN)
    except WordPressError as error:
        return _response({"error": "WordPress did not accept this credential for authoring.", "code": error.category},
            HTTPStatus.CONFLICT)
    except (ValidationError, IntegrityError):
        return _response({"error": "Check the site address, username, application password and any existing connection."},
            HTTPStatus.CONFLICT)


@require_POST
def wordpress_disconnect(request, organization_id, project_id, connection_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
        if not ratelimit.consume(request, action="wordpress_connect", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"revision"})
        if not WordPressConnection.objects.filter(pk=connection_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        connection = disconnect(connection_id=connection_id, actor=request.user, expected_revision=body["revision"])
        return _response({"project_id": project.pk, "connection": _connection(connection),
            "remote_access_removal": REMOTE_REMOVAL})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current WordPress management access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "The connection changed or a publication is in flight; refresh and retry."}, HTTPStatus.CONFLICT)


@require_POST
def wordpress_mode(request, organization_id, project_id, connection_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        _recent_authentication(request, request.user)
        body = _body(request, {"revision", "mode"})
        if not WordPressConnection.objects.filter(pk=connection_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        connection = change_mode(connection_id=connection_id, actor=request.user, expected_revision=body["revision"], mode=body["mode"])
        return _response({"project_id": project.pk, "connection": _connection(connection)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reauthenticate with current manager access."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "The connection changed or this account cannot publish live posts."}, HTTPStatus.CONFLICT)


@require_GET
def wordpress_preview(request, organization_id, project_id, revision_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        return _response({"project_id": project.pk, "preview": preview(project=project, actor=request.user, revision_id=revision_id)})
    except PermissionDenied:
        return _response({"error": "Current project access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Only the latest human-approved revision can be previewed for publication."}, HTTPStatus.CONFLICT)


@require_http_methods(["POST"])
def wordpress_publications(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="wordpress_publish", user=request.user):
            return _response({"error": "Too many publication requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"connection_id", "connection_revision", "content_revision_id", "target_status",
                               "request_key", "confirm_live"})
        publication = queue_publication(project=project, actor=request.user, connection_id=body["connection_id"],
            connection_revision=body["connection_revision"], revision_id=body["content_revision_id"],
            target_status=body["target_status"], request_key=body["request_key"], confirm_live=body["confirm_live"])
        publication = WordPressPublication.objects.select_related("connection", "content_revision").get(pk=publication.pk)
        return _response({"project_id": project.pk, "publication": publication_payload(publication)}, HTTPStatus.ACCEPTED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Publishing requires current approval access to this project and its verified site."},
            HTTPStatus.FORBIDDEN)
    except (ValidationError, IntegrityError):
        return _response({"error": "Check the approved revision, connection, confirmation and any unresolved earlier attempt."},
            HTTPStatus.CONFLICT)


@require_POST
def wordpress_reconcile(request, organization_id, project_id, publication_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="wordpress_publish", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        if _body(request, set()) != {}:
            raise ValidationError("Use an empty reconciliation request.")
        if not WordPressPublication.objects.filter(pk=publication_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        publication = reconcile(publication_id=publication_id, actor=request.user)
        publication = WordPressPublication.objects.select_related("connection", "content_revision").get(pk=publication.pk)
        return _response({"project_id": project.pk, "publication": publication_payload(publication)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reconciliation requires current approval access."}, HTTPStatus.FORBIDDEN)
    except WordPressError as error:
        return _response({"error": "The site search did not settle this attempt; it stays unresolved.", "code": error.category},
            HTTPStatus.CONFLICT)
    except ValidationError:
        return _response({"error": "Wait for the attempt to settle, and reconnect the same site if needed."}, HTTPStatus.CONFLICT)
