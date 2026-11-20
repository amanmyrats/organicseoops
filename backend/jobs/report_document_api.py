import json
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET, require_http_methods

from .findings_api import _error, _response
from .models import ProjectReportDocument
from .report_api import _access
from .report_documents import DOCUMENTS_METHOD, create_report_document, template_catalog

MAX_BODY_BYTES = 4096
LIST_LIMIT = 50


def _summary(row):
    return {"id": row.pk, "template": row.template, "title": row.title, "widget_count": len(row.widgets),
            "widget_kinds": [widget["kind"] for widget in row.widgets], "size_bytes": row.size_bytes,
            "content_sha256": row.content_sha256, "created_at": row.created_at.isoformat(),
            "branded": row.branding is not None, "state": "frozen_document"}


def _body(request):
    if len(request.body) > MAX_BODY_BYTES:
        raise ValidationError("Choose a bounded report document request.")
    try:
        data = json.loads(request.body)
    except (UnicodeError, ValueError):
        raise ValidationError("Choose a valid report document request.") from None
    if type(data) is not dict or set(data) != {"request_key", "template", "title", "sources"}:
        raise ValidationError("Choose exact report document fields.")
    return data


@require_http_methods(["GET", "POST"])
def project_report_documents(request, organization_id, project_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    if request.method == "GET":
        rows = list(ProjectReportDocument.objects.filter(project=project).order_by("-created_at", "-pk")[:LIST_LIMIT + 1])
        return _response({"project_id": project.pk, "method": DOCUMENTS_METHOD, "templates": template_catalog(),
                          "documents": [_summary(row) for row in rows[:LIST_LIMIT]],
                          "has_more": len(rows) > LIST_LIMIT})
    if not ratelimit.consume(request, action="report_export", user=request.user):
        return _error("Too many report requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        body = _body(request)
        document, created = create_report_document(project=project, actor=request.user,
            request_key=body["request_key"], template=body["template"], title=body["title"],
            sources=body["sources"])
    except PermissionDenied:
        return _error("Report sources are unavailable in this project.", HTTPStatus.NOT_FOUND)
    except ValidationError:
        return _error("Choose a known template, a title and bounded project report sources.", HTTPStatus.CONFLICT)
    return _response({"project_id": project.pk, "document": _summary(document)},
                     HTTPStatus.CREATED if created else HTTPStatus.OK)


@require_GET
def project_report_document(request, organization_id, project_id, document_id):
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    document = ProjectReportDocument.objects.filter(pk=document_id, project=project).first()
    if document is None:
        return _error("Report document not found.", HTTPStatus.NOT_FOUND)
    return _response({"project_id": project.pk, "method": DOCUMENTS_METHOD,
                      "document": {**_summary(document), "widgets": document.widgets,
                                   "branding": document.branding}})


@require_GET
def project_report_document_logo(request, organization_id, project_id, document_id):
    """The logo a document froze at creation (C10.2b2), never the organization's current one."""
    project, error = _access(request, organization_id, project_id)
    if error:
        return error
    document = (ProjectReportDocument.objects.select_related("branding_logo")
                .filter(pk=document_id, project=project, branding_logo__organization_id=project.organization_id)
                .first())
    if document is None:
        return _error("Report logo not found.", HTTPStatus.NOT_FOUND)
    from .report_branding_api import logo_file_response
    return logo_file_response(document.branding_logo)
