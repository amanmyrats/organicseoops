"""CI-10 C10.2c live report link API: owner/admin issue and revoke; the bearer link serves frozen documents only."""
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.utils import timezone
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from .findings_api import _error, _payload, _response
from .models import ProjectReportLiveShare
from .report_documents import DOCUMENTS_METHOD
from .report_live_shares import (DISCLOSURE, LIVE_METHOD, create_live_share, read_live_logo, read_live_report,
                                 revoke_live_share)
from .report_share_api import _owner_access


def _share_summary(share):
    now = timezone.now()
    return {"id": share.pk, "document_id": share.document_id, "series": {
                "template": share.series_template, "title": share.series_title, "widget_kinds": share.series_kinds},
            "intended_recipient": share.intended_recipient, "expires_at": share.expires_at.isoformat(),
            "revoked_at": share.revoked_at.isoformat() if share.revoked_at else None,
            "state": "revoked" if share.revoked_at else "expired" if share.expires_at <= now else "active"}


@require_http_methods(["GET", "POST"])
def project_report_live_shares(request, organization_id, project_id):
    project, error = _owner_access(request, organization_id, project_id)
    if error:
        return error
    if request.method == "GET":
        shares = list(ProjectReportLiveShare.objects.filter(project=project).order_by("-created_at", "-pk")[:51])
        return _response({"method": LIVE_METHOD, "shares": [_share_summary(share) for share in shares[:50]],
                          "has_more": len(shares) > 50, "disclosure": DISCLOSURE})
    if not ratelimit.consume(request, action="report_share_create", user=request.user):
        return _error("Too many share requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        body = _payload(request, {"document_id", "request_key", "intended_recipient", "expires_hours",
                                  "acknowledge_link_access"})
        share, token = create_live_share(project=project, actor=request.user, document_id=body["document_id"],
            request_key=body["request_key"], recipient_email=body["intended_recipient"],
            expires_hours=body["expires_hours"], acknowledge_link_access=body["acknowledge_link_access"],
            request_id=getattr(request, "request_id", ""))
    except PermissionDenied:
        return _error("Report document unavailable for a live link.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error("Choose one of your report documents, a recipient, an expiry of 1 to 168 hours and "
                      "acknowledge bearer-link access.", HTTPStatus.CONFLICT)
    payload = {"share": _share_summary(share), "disclosure": DISCLOSURE}
    if token is not None:
        payload["link_path"] = f"/api/reports/live/{token}/"
    else:
        payload["link_unavailable"] = "This request was already issued; revoke and create a new link if the original was lost."
    return _response(payload, HTTPStatus.CREATED if token else HTTPStatus.OK)


@require_POST
def project_report_live_share_revoke(request, organization_id, project_id, share_id):
    project, error = _owner_access(request, organization_id, project_id)
    if error:
        return error
    if not ratelimit.consume(request, action="report_share_revoke", user=request.user):
        return _error("Too many share requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        _payload(request, set())
        share = revoke_live_share(project=project, actor=request.user, share_id=share_id,
                                  request_id=getattr(request, "request_id", ""))
    except PermissionDenied:
        return _error("Share not found.", HTTPStatus.NOT_FOUND)
    except ValidationError:
        return _error("Invalid revocation request.", HTTPStatus.BAD_REQUEST)
    return _response({"share": _share_summary(share)})


def _bearer(response):
    response["X-Robots-Tag"] = "noindex, nofollow"
    response["Referrer-Policy"] = "no-referrer"
    return response


def _document_id(request):
    if not request.GET:
        return None
    value = request.GET.get("document", "")
    if set(request.GET) != {"document"} or not value.isascii() or not value.isdigit() or len(value) > 12:
        raise PermissionDenied
    return int(value)


@require_GET
def live_report(request, token):
    """The date switcher (series newest first, ≤50) and one stored document, as frozen; `?document=<id>`."""
    if not ratelimit.consume(request, action="report_share_read"):
        return _bearer(_error("Too many share requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS))
    try:
        share, rows, has_more, document = read_live_report(token, _document_id(request))
    except PermissionDenied:
        return _bearer(_error("Shared report unavailable.", HTTPStatus.NOT_FOUND))
    return _bearer(_response({
        "method": LIVE_METHOD, "documents_method": DOCUMENTS_METHOD, "expires_at": share.expires_at.isoformat(),
        "series": {"template": share.series_template, "title": share.series_title,
                   "widget_kinds": share.series_kinds},
        "documents": [{"id": row.pk, "created_at": row.created_at.isoformat()} for row in rows],
        "has_more": has_more,
        "document": {"id": document.pk, "template": document.template, "title": document.title,
                     "created_at": document.created_at.isoformat(), "content_sha256": document.content_sha256,
                     "widgets": document.widgets, "branding": document.branding,
                     "logo_path": (f"/api/reports/live/{token}/documents/{document.pk}/logo/"
                                   if document.branding_logo_id else None)},
        "frozen": "Each document is shown as stored at its creation; this link never recomputes live data."}))


@require_GET
def live_report_logo(request, token, document_id):
    if not ratelimit.consume(request, action="report_share_read"):
        return _bearer(_error("Too many share requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS))
    try:
        logo = read_live_logo(token, document_id)
    except PermissionDenied:
        return _bearer(_error("Report logo not found.", HTTPStatus.NOT_FOUND))
    from .report_branding_api import logo_file_response
    return logo_file_response(logo)
