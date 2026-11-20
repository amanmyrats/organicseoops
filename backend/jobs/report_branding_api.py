from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.http import HttpResponse
from django.views.decorators.http import require_http_methods

from tenancy.models import Organization
from tenancy.services import Action, require_organization_action

from .findings_api import _error, _payload, _response
from .report_branding import (BACKGROUND, BRANDING_METHOD, MAX_NAME, MIN_CONTRAST, clear_report_branding,
                              set_report_branding)
from .report_branding_models import OrganizationReportBranding
from .report_logo import MAX_LOGO_BYTES, MAX_SIDE, clear_report_logo, logo_reference, set_report_logo

FIELDS = {"display_name", "primary_color", "accent_color", "expected_revision"}


def _can_edit(organization, user):
    try:
        require_organization_action(organization=organization, user=user, action=Action.MANAGE_REPORT_BRANDING)
    except PermissionDenied:
        return False
    return True


def _state(organization, user):
    row = OrganizationReportBranding.objects.select_related("logo").filter(organization=organization).first()
    branding = None if row is None else {
        "display_name": row.display_name, "primary_color": row.primary_color, "accent_color": row.accent_color,
        "logo": logo_reference(row.logo) if row.logo else None, "revision": row.revision,
        "updated_at": row.updated_at.isoformat(),
        "updated_by": "you" if row.updated_by_id == user.pk else "another_member"}
    return {"organization_id": organization.pk, "method": BRANDING_METHOD, "branding": branding,
            "can_edit": _can_edit(organization, user),
            "rules": {"display_name_max_length": MAX_NAME, "color_format": "#rrggbb",
                      "min_contrast_ratio": str(MIN_CONTRAST), "contrast_against": BACKGROUND,
                      "primary_color_use": "header band behind white text",
                      "accent_color_use": "headings and accents on the white page",
                      "logo_types": ["image/png", "image/jpeg"], "logo_max_bytes": MAX_LOGO_BYTES,
                      "logo_max_side_px": MAX_SIDE, "logo_type_from": "file bytes, never the name or declared type",
                      "frozen": "documents copy the branding at creation; later edits never change them"}}


def logo_file_response(logo):
    """Serve stored logo bytes inertly: their own sniffed type, no sniffing, no script, never cached shared."""
    response = HttpResponse(bytes(logo.content), content_type=logo.content_type)
    extension = "png" if logo.content_type == "image/png" else "jpg"
    response["Content-Disposition"] = f'inline; filename="report-logo.{extension}"'
    response["Content-Length"] = str(logo.size_bytes)
    response["Cache-Control"] = "private, no-store"
    response["X-Content-Type-Options"] = "nosniff"
    response["Content-Security-Policy"] = "default-src 'none'; sandbox"
    response["Cross-Origin-Resource-Policy"] = "same-origin"
    response["X-Robots-Tag"] = "noindex, nofollow"
    response["Referrer-Policy"] = "no-referrer"
    return response


def _expected_revision(request):
    value = request.GET.get("expected_revision", "")
    if set(request.GET) != {"expected_revision"} or not value.isascii() or not value.isdigit() or len(value) > 9:
        raise ValidationError("Choose the branding revision you edited.")
    return int(value)


def _logo_body(request):
    """The raw request body, or None when too large (refused by its declared length before it is read)."""
    try:
        declared = int(request.META.get("CONTENT_LENGTH") or 0)
    except ValueError:
        raise ValidationError("Choose a PNG or JPEG logo.") from None
    if declared > MAX_LOGO_BYTES:
        return None
    data = request.body
    return data if len(data) <= MAX_LOGO_BYTES else None


@require_http_methods(["GET", "POST", "DELETE"])
def organization_report_branding(request, organization_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    organization = Organization.objects.for_user(request.user).filter(pk=organization_id).first()
    if organization is None:
        return _error("Organization not found.", HTTPStatus.NOT_FOUND)
    if request.method == "GET":
        return _response(_state(organization, request.user))
    if not _can_edit(organization, request.user):
        return _error("Only owners and admins can change report branding.", HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action="report_branding_write", user=request.user):
        return _error("Too many branding changes. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        if request.method == "DELETE":
            clear_report_branding(organization=organization, actor=request.user)
        else:
            body = _payload(request, FIELDS)
            set_report_branding(organization=organization, actor=request.user, display_name=body["display_name"],
                                primary_color=body["primary_color"], accent_color=body["accent_color"],
                                expected_revision=body["expected_revision"])
    except PermissionDenied:
        return _error("Only owners and admins can change report branding.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error("Choose a display name of 1 to 80 characters and two #rrggbb colours with at least 4.5:1 "
                      "contrast against white, editing the current revision.", HTTPStatus.CONFLICT)
    return _response(_state(organization, request.user))


@require_http_methods(["GET", "POST", "DELETE"])
def organization_report_logo(request, organization_id):
    """GET serves the current logo to any member; POST (raw PNG/JPEG body) or DELETE, both with
    `?expected_revision=`, replace or remove it for owners and admins."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    organization = Organization.objects.for_user(request.user).filter(pk=organization_id).first()
    if organization is None:
        return _error("Organization not found.", HTTPStatus.NOT_FOUND)
    if request.method == "GET":
        row = OrganizationReportBranding.objects.select_related("logo").filter(organization=organization).first()
        if row is None or row.logo is None:
            return _error("Report logo not found.", HTTPStatus.NOT_FOUND)
        return logo_file_response(row.logo)
    if not _can_edit(organization, request.user):
        return _error("Only owners and admins can change report branding.", HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action="report_branding_write", user=request.user):
        return _error("Too many branding changes. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        expected_revision = _expected_revision(request)
        if request.method == "DELETE":
            clear_report_logo(organization=organization, actor=request.user, expected_revision=expected_revision)
        else:
            data = _logo_body(request)
            if data is None:
                return _error("Choose a PNG or JPEG logo of at most 256 KB.", HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            set_report_logo(organization=organization, actor=request.user, data=data,
                            expected_revision=expected_revision)
    except PermissionDenied:
        return _error("Only owners and admins can change report branding.", HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _error("Choose a PNG or JPEG logo of at most 256 KB and 2048 pixels per side, after setting the "
                      "display name and colours, editing the current revision.", HTTPStatus.CONFLICT)
    return _response(_state(organization, request.user))
