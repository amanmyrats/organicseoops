from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_http_methods

from tenancy.models import Organization
from tenancy.services import Action, require_organization_action

from .findings_api import _error, _payload, _response
from .report_branding import (BACKGROUND, BRANDING_METHOD, MAX_NAME, MIN_CONTRAST, clear_report_branding,
                              set_report_branding)
from .report_branding_models import OrganizationReportBranding

FIELDS = {"display_name", "primary_color", "accent_color", "expected_revision"}


def _can_edit(organization, user):
    try:
        require_organization_action(organization=organization, user=user, action=Action.MANAGE_REPORT_BRANDING)
    except PermissionDenied:
        return False
    return True


def _state(organization, user):
    row = OrganizationReportBranding.objects.filter(organization=organization).first()
    branding = None if row is None else {
        "display_name": row.display_name, "primary_color": row.primary_color, "accent_color": row.accent_color,
        "logo": None, "revision": row.revision, "updated_at": row.updated_at.isoformat(),
        "updated_by": "you" if row.updated_by_id == user.pk else "another_member"}
    return {"organization_id": organization.pk, "method": BRANDING_METHOD, "branding": branding,
            "can_edit": _can_edit(organization, user),
            "rules": {"display_name_max_length": MAX_NAME, "color_format": "#rrggbb",
                      "min_contrast_ratio": str(MIN_CONTRAST), "contrast_against": BACKGROUND,
                      "primary_color_use": "header band behind white text",
                      "accent_color_use": "headings and accents on the white page",
                      "frozen": "documents copy the branding at creation; later edits never change them"}}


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
