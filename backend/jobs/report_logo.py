"""CI-10 C10.2b2 report logo (part of `organization-report-branding-v1`).

An organization's owners and admins may add one PNG or JPEG logo (≤256 KB, ≤2048 px per side) to its report
branding. The type is decided by the bytes alone (a strict PNG chunk walk with CRC checks, or a JPEG marker walk
to a baseline/progressive frame and the end-of-image marker); the filename and the declared content type are
ignored, and anything else (SVG, GIF, WebP, PNG trailing data, a truncated file) is refused. The structure is
checked, not decoded, so a renderer must tolerate a logo it cannot decode. The bytes live in the
database (`OrganizationReportLogo`, immutable, one row per organization and digest), not in artifact storage.

A document created while a logo is set freezes `{sha256, content_type, size_bytes, width, height}` and keeps the
row by reference (`ProjectReportDocument.branding_logo`, PROTECT). Replacing or removing the logo prunes only
rows that no document references and that are not current, under the organization lock. At most
`MAX_RETAINED` logos are kept per organization (current plus those documents still use), which bounds the
export archive (D435: 20 × ~350 KB base64).
"""
import struct
import zlib
from hashlib import sha256

from django.core.exceptions import ValidationError
from django.db import transaction

from tenancy.models import Organization
from tenancy.services import Action, require_organization_action

from .report_branding_models import OrganizationReportBranding, OrganizationReportLogo

MAX_LOGO_BYTES = 256 * 1024
MAX_SIDE = 2048
MAX_RETAINED = 20
LOGO_KEYS = frozenset({"sha256", "content_type", "size_bytes", "width", "height"})
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
# Valid PNG colour type → allowed bit depths (PNG spec, IHDR).
_PNG_DEPTHS = {0: {1, 2, 4, 8, 16}, 2: {8, 16}, 3: {1, 2, 4, 8}, 4: {8, 16}, 6: {8, 16}}
_JPEG_FRAMES = {0xC0, 0xC1, 0xC2}  # baseline, extended sequential and progressive Huffman frames
_JPEG_OTHER_FRAMES = {0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}


def _refuse():
    raise ValidationError("Choose a PNG or JPEG logo of at most 256 KB and 2048 pixels per side.")


def _png(data):
    position, width, height, seen_data = 8, None, None, False
    while True:
        if position + 12 > len(data):
            _refuse()
        length, = struct.unpack(">I", data[position:position + 4])
        kind = data[position + 4:position + 8]
        end = position + 12 + length
        if length > MAX_LOGO_BYTES or end > len(data) or not kind.isalpha() or not kind.isascii():
            _refuse()
        body = data[position + 8:end - 4]
        if struct.unpack(">I", data[end - 4:end])[0] != zlib.crc32(kind + body):
            _refuse()
        if width is None:
            if kind != b"IHDR" or length != 13:
                _refuse()
            width, height, depth, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", body)
            if depth not in _PNG_DEPTHS.get(color, ()) or compression or filtering or interlace not in (0, 1):
                _refuse()
        elif kind == b"IHDR":
            _refuse()
        elif kind == b"IDAT":
            seen_data = True
        elif kind == b"IEND":
            if length or not seen_data or end != len(data):
                _refuse()
            return "image/png", width, height
        position = end


def _jpeg(data):
    position, frame = 2, None
    while True:
        if position + 4 > len(data) or data[position] != 0xFF:
            _refuse()
        marker = data[position + 1]
        if marker == 0xFF:  # fill byte before a marker
            position += 1
            continue
        if marker in (0x01, 0xD8, 0xD9) or 0xD0 <= marker <= 0xD7 or marker == 0x00:
            _refuse()  # no standalone marker belongs before the scan
        length, = struct.unpack(">H", data[position + 2:position + 4])
        if length < 2 or position + 2 + length > len(data):
            _refuse()
        if marker in _JPEG_OTHER_FRAMES or (marker in _JPEG_FRAMES and frame is not None):
            _refuse()
        if marker in _JPEG_FRAMES:
            if length < 8:
                _refuse()
            height, width = struct.unpack(">HH", data[position + 5:position + 9])
            frame = (width, height)
        if marker == 0xDA:  # start of scan: entropy-coded data runs to the end-of-image marker
            if frame is None or not data.endswith(b"\xff\xd9") or len(data) < position + 2 + length + 2:
                _refuse()
            return "image/jpeg", frame[0], frame[1]
        position += 2 + length


def inspect_logo(data):
    """`(content_type, width, height)` of PNG or JPEG bytes, decided by the bytes only; ValidationError else."""
    if type(data) is not bytes or not 1 <= len(data) <= MAX_LOGO_BYTES:
        _refuse()
    if data.startswith(PNG_SIGNATURE):
        result = _png(data)
    elif data.startswith(b"\xff\xd8\xff"):
        result = _jpeg(data)
    else:
        _refuse()
    if not (1 <= result[1] <= MAX_SIDE and 1 <= result[2] <= MAX_SIDE):
        _refuse()
    return result


def validate_logo_row(row):
    """Model guard: the stored type, size, digest and dimensions are the bytes' own."""
    data = bytes(row.content) if row.content is not None else None
    content_type, width, height = inspect_logo(data)
    if (row.content_type, row.width, row.height, row.size_bytes, row.sha256) != (
            content_type, width, height, len(data), sha256(data).hexdigest()):
        raise ValidationError("Report logo metadata does not match its bytes.")


def logo_reference(logo):
    """The frozen reference a document stores in `branding.logo`."""
    return {"sha256": logo.sha256, "content_type": logo.content_type, "size_bytes": logo.size_bytes,
            "width": logo.width, "height": logo.height}


def _prune(organization, keep):
    """Delete this organization's logos that are not current and that no document references."""
    OrganizationReportLogo.objects.filter(organization=organization, report_documents__isnull=True).exclude(
        pk__in=[keep] if keep else []).delete()


def _locked_branding(organization, actor, expected_revision):
    if type(expected_revision) is not int or expected_revision < 1:
        raise ValidationError("Choose the branding revision you edited.")
    organization = Organization.objects.select_for_update().get(pk=organization.pk)
    require_organization_action(organization=organization, user=actor, action=Action.MANAGE_REPORT_BRANDING)
    row = OrganizationReportBranding.objects.filter(organization=organization).first()
    if row is None or row.revision != expected_revision:
        raise ValidationError("Set the display name and colours first, editing the current revision.")
    return organization, row


def set_report_logo(*, organization, actor, data, expected_revision):
    """Make `data` the branding's logo; documents already issued keep the logo they froze."""
    content_type, width, height = inspect_logo(data)
    digest = sha256(data).hexdigest()
    with transaction.atomic():
        organization, row = _locked_branding(organization, actor, expected_revision)
        logo = OrganizationReportLogo.objects.filter(organization=organization, sha256=digest).first()
        if logo is None:
            _prune(organization, row.logo_id)  # free unreferenced rows before counting
            if OrganizationReportLogo.objects.filter(organization=organization).count() >= MAX_RETAINED:
                raise ValidationError("Too many logos are still used by report documents.")
            logo = OrganizationReportLogo.objects.create(organization=organization, content=data,
                content_type=content_type, sha256=digest, size_bytes=len(data), width=width, height=height,
                uploaded_by=actor)
        row.logo = logo
        row.revision += 1
        row.updated_by = actor
        row.save()
        _prune(organization, logo.pk)
        return row


def clear_report_logo(*, organization, actor, expected_revision):
    """Remove the branding's logo (the name and colours stay)."""
    with transaction.atomic():
        organization, row = _locked_branding(organization, actor, expected_revision)
        if row.logo_id is not None:
            row.logo = None
            row.revision += 1
            row.updated_by = actor
            row.save()
        _prune(organization, None)
        return row


def prune_after_branding_removed(organization):
    """Called under the organization lock after the branding row was deleted."""
    _prune(organization, None)
