"""Private website API connector status, document preview, site validation, publication and reconciliation."""
from http import HTTPStatus
import re

from allauth.core import ratelimit
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_GET, require_POST

from integrations.oauth_views import _project, _response
from jobs.models import ContentRevision
from tenancy.services import Action, require_project_action
from .site_api import (approved_revision, connector_status, prepare, publication_payload, queue_publication,
                       reconcile, validate_remote)
from .site_api_document import PUBLISHABLE_KINDS
from .site_api_models import SiteApiAssignment, SiteApiPublication
from .site_api_transport import SiteApiError
from .views import _allowed, _body


def _connector(assignment, project):
    row = assignment.connector
    return {"id": row.pk, "name": row.name, "site_url": row.site_url, "api_host": row.api_base_url.split("/")[2],
        "languages": row.languages, "default_author": row.default_author, "revision": row.revision,
        "verified_at": row.verified_at.isoformat() if row.verified_at else None,
        "assigned_at": assignment.assigned_at.isoformat(), "status": connector_status(project, assignment)}


def _approved(project):
    rows = []
    for revision in ContentRevision.objects.filter(project=project, state="approved", kind__in=PUBLISHABLE_KINDS).order_by("-pk")[:60]:
        try:
            approved_revision(project, revision.pk)
        except (ValidationError, PermissionDenied):
            continue
        rows.append({"id": revision.pk, "item_id": revision.item_id, "revision": revision.revision, "title": revision.title,
            "kind": revision.kind, "meta_description": revision.meta_description, "approved_at": revision.approved_at.isoformat()})
        if len(rows) == 20:
            break
    return rows


@require_GET
def site_api_overview(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        before = request.GET.get("before")
        if set(request.GET) - {"before"} or before is not None and not re.fullmatch(r"[1-9][0-9]{0,18}", before):
            raise ValidationError("Choose a valid history cursor.")
        publications = SiteApiPublication.objects.filter(project=project, organization_id=organization_id).select_related(
            "connector", "content_revision")
        if before:
            publications = publications.filter(pk__lt=int(before))
        rows = list(publications.order_by("-pk")[:21])
        assignments = SiteApiAssignment.objects.filter(organization_id=organization_id, revoked_at__isnull=True).select_related(
            "connector").order_by("connector__name", "pk")[:20]
        return _response({"project_id": project.pk, "enabled": settings.SITE_API_PUBLISHING_ENABLED,
            "can_approve": _allowed(project, request.user, Action.APPROVE),
            "connectors": [_connector(row, project) for row in assignments],
            "approved_revisions": _approved(project),
            "publications": [publication_payload(row) for row in rows[:20]],
            "next_before": rows[19].pk if len(rows) > 20 else None})
    except PermissionDenied:
        return _response({"error": "Current project access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Choose a valid history cursor."}, HTTPStatus.BAD_REQUEST)


def _selection(request, extra=frozenset()):
    return _body(request, {"connector_id", "content_revision_id", "package", *extra}, limit=8192)


@require_POST
def site_api_preview(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        body = _selection(request)
        result = prepare(project=project, actor=request.user, connector_id=body["connector_id"],
            revision_id=body["content_revision_id"], package=body["package"])
        return _response({"project_id": project.pk, "preview": result})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current project access or connector assignment unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError as error:
        return _response({"error": error.messages[0] if error.messages else "Check the publication details."}, HTTPStatus.CONFLICT)


@require_POST
def site_api_validate(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="site_api_publish", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _selection(request)
        result = validate_remote(project=project, actor=request.user, connector_id=body["connector_id"],
            revision_id=body["content_revision_id"], package=body["package"])
        return _response({"project_id": project.pk, "validation": result})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Site validation requires current approval access and an assigned connector."},
            HTTPStatus.FORBIDDEN)
    except SiteApiError as error:
        return _response({"error": "The website did not complete validation.", "code": error.category}, HTTPStatus.BAD_GATEWAY)
    except ValidationError as error:
        return _response({"error": error.messages[0] if error.messages else "Check the publication details."}, HTTPStatus.CONFLICT)


@require_POST
def site_api_publications(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="site_api_publish", user=request.user):
            return _response({"error": "Too many publication requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _selection(request, {"connector_revision", "request_key"})
        publication = queue_publication(project=project, actor=request.user, connector_id=body["connector_id"],
            connector_revision=body["connector_revision"], revision_id=body["content_revision_id"],
            package=body["package"], request_key=body["request_key"])
        publication = SiteApiPublication.objects.select_related("connector", "content_revision").get(pk=publication.pk)
        return _response({"project_id": project.pk, "publication": publication_payload(publication)}, HTTPStatus.ACCEPTED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Publishing requires current approval access and an assigned connector for a verified site."},
            HTTPStatus.FORBIDDEN)
    except IntegrityError:
        return _response({"error": "Reconcile the earlier attempt for this content before another one."}, HTTPStatus.CONFLICT)
    except ValidationError as error:
        return _response({"error": error.messages[0] if error.messages else "Check the publication details."}, HTTPStatus.CONFLICT)


@require_POST
def site_api_reconcile(request, organization_id, project_id, publication_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="site_api_publish", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        if _body(request, set()) != {}:
            raise ValidationError("Use an empty reconciliation request.")
        if not SiteApiPublication.objects.filter(pk=publication_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        publication = reconcile(publication_id=publication_id, actor=request.user)
        publication = SiteApiPublication.objects.select_related("connector", "content_revision").get(pk=publication.pk)
        return _response({"project_id": project.pk, "publication": publication_payload(publication)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reconciliation requires current approval access."}, HTTPStatus.FORBIDDEN)
    except SiteApiError as error:
        return _response({"error": "The site search did not settle this attempt; it stays unresolved.", "code": error.category},
            HTTPStatus.CONFLICT)
    except ValidationError:
        return _response({"error": "Wait for the attempt to settle and check the connector assignment."}, HTTPStatus.CONFLICT)
