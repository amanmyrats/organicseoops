"""CI-10 C10.2b1 report branding (`organization-report-branding-v1`).

An organization's owners and admins choose a display name and two colours for its report documents:
- `primary_color` is the header band behind white text;
- `accent_color` is headings, rules and chart accents on the white page.
Both must reach the WCAG 2.2 AA contrast ratio for normal text (4.5:1) against white (#ffffff), using the WCAG
relative-luminance formula; that one check covers both uses. A document freezes the branding at creation
(`frozen_branding`); the optional logo (C10.2b2) is in `report_logo.py`.
"""
import re
import unicodedata

from django.core.exceptions import ValidationError
from django.db import transaction

from tenancy.models import Organization
from tenancy.services import Action, require_organization_action

from .report_branding_models import OrganizationReportBranding

BRANDING_METHOD = "organization-report-branding-v1"
MAX_NAME = 80
MIN_CONTRAST = 4.5
BACKGROUND = "#ffffff"
FROZEN_KEYS = frozenset({"method", "display_name", "primary_color", "accent_color", "logo"})
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")


def _luminance(color):
    channels = []
    for start in (1, 3, 5):
        value = int(color[start:start + 2], 16) / 255
        channels.append(value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4)
    red, green, blue = channels
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def contrast_ratio(first, second):
    """WCAG 2.2 contrast ratio (L1 + 0.05) / (L2 + 0.05) of two `#rrggbb` colours, lighter over darker."""
    lighter, darker = sorted((_luminance(first), _luminance(second)), reverse=True)
    return (lighter + 0.05) / (darker + 0.05)


def clean_color(value):
    if type(value) is not str or not _COLOR.fullmatch(value):
        raise ValidationError("Choose a colour as #rrggbb.")
    value = value.lower()
    if contrast_ratio(value, BACKGROUND) < MIN_CONTRAST:
        raise ValidationError("Choose a colour with at least 4.5:1 contrast against white.")
    return value


def clean_name(value):
    # Cc/Cf cover control, zero-width and bidi override characters; Zl/Zp are line and paragraph separators.
    if (type(value) is not str or value != value.strip() or not 1 <= len(value) <= MAX_NAME
        or any(unicodedata.category(char) in {"Cc", "Cf", "Cs", "Zl", "Zp"} for char in value)):
        raise ValidationError("Choose a display name of 1 to 80 characters without control characters.")
    return value


def clean_branding(display_name, primary_color, accent_color):
    return clean_name(display_name), clean_color(primary_color), clean_color(accent_color)


def frozen_branding(organization):
    """`(branding, logo)` as a document copies them: the frozen dict (None without branding) and the logo row
    it keeps by reference (None without a logo)."""
    from .report_logo import logo_reference
    row = OrganizationReportBranding.objects.select_related("logo").filter(organization=organization).first()
    if row is None:
        return None, None
    return ({"method": BRANDING_METHOD, "display_name": row.display_name, "primary_color": row.primary_color,
             "accent_color": row.accent_color, "logo": logo_reference(row.logo) if row.logo else None}, row.logo)


def validate_frozen_branding(value, logo=None, organization_id=None):
    """Model guard for a document's stored branding: None, or exactly the frozen shape with valid values.

    `logo` is the document's referenced logo row: present exactly when `value["logo"]` is, of the document's
    organization, and matching the frozen reference (a C10.2b1 document has `logo: null` and no row)."""
    from .report_logo import LOGO_KEYS, logo_reference
    if value is None:
        if logo is not None:
            raise ValidationError("A report logo needs its frozen branding.")
        return
    if type(value) is not dict or set(value) != FROZEN_KEYS or value["method"] != BRANDING_METHOD:
        raise ValidationError("Report branding has an unexpected shape.")
    frozen_logo = value["logo"]
    if frozen_logo is None:
        if logo is not None:
            raise ValidationError("A report logo needs its frozen reference.")
    elif (type(frozen_logo) is not dict or set(frozen_logo) != LOGO_KEYS or logo is None
          or logo.organization_id != organization_id or frozen_logo != logo_reference(logo)):
        raise ValidationError("Report branding logo does not match its stored logo.")
    cleaned = clean_branding(value["display_name"], value["primary_color"], value["accent_color"])
    if cleaned != (value["display_name"], value["primary_color"], value["accent_color"]):
        raise ValidationError("Report branding colours must be stored in lowercase.")


def set_report_branding(*, organization, actor, display_name, primary_color, accent_color, expected_revision):
    """Create or replace the branding; `expected_revision` is 0 for none yet, else the current revision."""
    if type(expected_revision) is not int or expected_revision < 0:
        raise ValidationError("Choose the branding revision you edited.")
    display_name, primary_color, accent_color = clean_branding(display_name, primary_color, accent_color)
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=organization.pk)
        require_organization_action(organization=organization, user=actor, action=Action.MANAGE_REPORT_BRANDING)
        row = OrganizationReportBranding.objects.filter(organization=organization).first()
        if (row.revision if row else 0) != expected_revision:
            raise ValidationError("The branding changed since you loaded it.")
        if row is None:
            return OrganizationReportBranding.objects.create(organization=organization, display_name=display_name,
                primary_color=primary_color, accent_color=accent_color, updated_by=actor)
        row.display_name, row.primary_color, row.accent_color = display_name, primary_color, accent_color
        row.revision += 1
        row.updated_by = actor
        row.save()
        return row


def clear_report_branding(*, organization, actor):
    """Remove the branding; documents already issued keep their frozen copy. Returns whether a row existed."""
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=organization.pk)
        require_organization_action(organization=organization, user=actor, action=Action.MANAGE_REPORT_BRANDING)
        deleted, _rows = OrganizationReportBranding.objects.filter(organization=organization).delete()
        from .report_logo import prune_after_branding_removed
        prune_after_branding_removed(organization)
        return bool(deleted)
