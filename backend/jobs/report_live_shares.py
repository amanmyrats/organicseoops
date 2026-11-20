"""CI-10 C10.2c live report links (`project-report-live-share-v1`): one expiring, revocable bearer link to a series
of frozen report documents, with a date switcher that lists the series by creation date and serves one stored
document unchanged. Disclosure, `CREATE_EXTERNAL_SHARE`, the billable check, the expiry bound (1–168 h), replay
without the token and the 10-active cap follow `report_shares.py`; the creator's role and the organization's
billable access are re-checked before and after every read.

Series key (D435 choice): project + share creator + template + title + ordered widget kinds of the shared
document. Document creation is `VIEW_PROJECT`, so the creator binding keeps other members (viewers included)
from adding documents to an externally shared link. No widget kind carries passive-source findings, so the
`require_ordinary_report_findings` rule of `report_shares.py` has nothing to refuse here.
"""
from datetime import timedelta
from hashlib import sha256
import re
from secrets import token_urlsafe

from django.core.exceptions import PermissionDenied, ValidationError
from django.core.validators import validate_email
from django.db import transaction
from django.db.models import Func, JSONField
from django.utils import timezone

from tenancy.models import AuditEvent, AuditEventType, Organization, Project
from tenancy.services import Action, require_project_action

from .models import ProjectReportDocument, ProjectReportLiveShare
from .usage import UsageLimitError, require_billable_access

LIVE_METHOD = "project-report-live-share-v1"
MAX_ACTIVE = 10
SERIES_LIMIT = 50
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")
DISCLOSURE = ("Anyone holding this link can view every report document in its series (same creator, template, "
              "title and widgets), including ones created later, until it expires or is revoked. Each document is "
              "shown as it was frozen; already viewed or saved copies cannot be erased.")


class _WidgetKinds(Func):
    """The ordered widget kinds of a stored document, computed in PostgreSQL so a series never loads widgets."""
    template = "jsonb_path_query_array(%(expressions)s, '$[*].kind')"
    output_field = JSONField()


def series_documents(share):
    return (ProjectReportDocument.objects.annotate(series_kinds=_WidgetKinds("widgets"))
            .filter(project_id=share.project_id, created_by_id=share.creator_id, template=share.series_template,
                    title=share.series_title, series_kinds=share.series_kinds))


def create_live_share(*, project, actor, document_id, request_key, recipient_email, expires_hours,
                      acknowledge_link_access, request_id=""):
    if (type(document_id) is not int or document_id < 1
        or type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key)
        or type(recipient_email) is not str or len(recipient_email) > 254
        or type(expires_hours) is not int or not 1 <= expires_hours <= 168
        or acknowledge_link_access is not True):
        raise ValidationError("Disclose the recipient, bearer-link risk and bounded expiry before sharing.")
    try:
        validate_email(recipient_email)
    except ValidationError:
        raise ValidationError("Choose a valid intended recipient.") from None
    recipient_email = recipient_email.strip().lower()
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.CREATE_EXTERNAL_SHARE)
        try:
            require_billable_access(organization=organization)
        except UsageLimitError:
            raise PermissionDenied from None
        # Only a document the sharer made can anchor a series bound to the sharer.
        document = ProjectReportDocument.objects.filter(pk=document_id, project=project, created_by=actor).first()
        if document is None:
            raise PermissionDenied
        existing = ProjectReportLiveShare.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.document_id != document.pk or existing.creator_id != actor.pk
                or existing.intended_recipient != recipient_email):
                raise ValidationError("Share request key belongs to a different document or recipient.")
            return existing, None  # Never replay a bearer token after an uncertain response.
        now = timezone.now()
        if ProjectReportLiveShare.objects.filter(project=project, revoked_at__isnull=True, expires_at__gt=now).count() >= MAX_ACTIVE:
            raise ValidationError("Review or revoke existing active live links before issuing another.")
        token = token_urlsafe(32)
        share = ProjectReportLiveShare.objects.create(project=project, document=document, creator=actor,
            series_template=document.template, series_title=document.title,
            series_kinds=[widget["kind"] for widget in document.widgets], request_key=request_key,
            token_digest=sha256(token.encode()).hexdigest(), intended_recipient=recipient_email,
            expires_at=now + timedelta(hours=expires_hours), disclosure_confirmed_at=now)
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.REPORT_SHARE_CREATED, request_id=request_id,
            details={"live_share_id": share.pk, "document_id": document.pk, "expires_at": share.expires_at.isoformat()})
        return share, token


def revoke_live_share(*, project, actor, share_id, request_id=""):
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.CREATE_EXTERNAL_SHARE)
        share = ProjectReportLiveShare.objects.select_for_update().filter(pk=share_id, project=project).first()
        if share is None:
            raise PermissionDenied
        if share.revoked_at is not None:
            return share
        share.revoked_at = timezone.now()
        share.save(update_fields=["revoked_at"])
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.REPORT_SHARE_REVOKED, request_id=request_id,
            details={"live_share_id": share.pk, "document_id": share.document_id})
        return share


def _current(digest):
    share = ProjectReportLiveShare.objects.select_related("project__organization", "creator").filter(
        token_digest=digest, revoked_at__isnull=True, expires_at__gt=timezone.now()).first()
    if share is None:
        raise PermissionDenied
    try:
        require_project_action(project=share.project, user=share.creator, action=Action.CREATE_EXTERNAL_SHARE)
        require_billable_access(organization=share.project.organization)
    except (PermissionDenied, UsageLimitError):
        raise PermissionDenied from None
    return share


def _read(token, read):
    if type(token) is not str or not TOKEN.fullmatch(token):
        raise PermissionDenied
    digest = sha256(token.encode()).hexdigest()
    share = _current(digest)
    result = read(share)
    final = _current(digest)  # revocation, expiry, role or billing loss during the read withholds the answer
    if (final.pk, final.project_id, final.creator_id) != (share.pk, share.project_id, share.creator_id):
        raise PermissionDenied
    return final, result


def read_live_report(token, document_id=None):
    """(share, newest series rows ≤50, has_more, selected stored document); the newest one when none is chosen."""
    def read(share):
        series = series_documents(share)
        rows = list(series.defer("widgets", "branding").order_by("-created_at", "-pk")[:SERIES_LIMIT + 1])
        if document_id is None:
            document = series.filter(pk=rows[0].pk).first() if rows else None
        else:
            document = series.filter(pk=document_id).first()
        if document is None:
            raise PermissionDenied
        return rows[:SERIES_LIMIT], len(rows) > SERIES_LIMIT, document
    share, (rows, has_more, document) = _read(token, read)
    return share, rows, has_more, document


def read_live_logo(token, document_id):
    """The logo one series document froze at creation, never the organization's current one."""
    def read(share):
        document = (series_documents(share).select_related("branding_logo")
                    .filter(pk=document_id, branding_logo__organization_id=share.project.organization_id).first())
        if document is None:
            raise PermissionDenied
        return document.branding_logo
    return _read(token, read)[1]
