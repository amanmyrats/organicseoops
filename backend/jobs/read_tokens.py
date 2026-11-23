"""CI-26 C26.1a project read tokens (`project-read-token-v1`).

An owner or admin (`CREATE_EXTERNAL_SHARE`, the live report link rule, since a token sends project data to whoever
holds it) issues a named token for one project with a bounded expiry (1–90 days). The token (`osr1_` + 43 URL-safe
characters) is returned once and only its SHA-256 digest is stored. Replaying the same request key returns the stored
token row without the token. At most `MAX_ACTIVE` unrevoked, unexpired tokens per project. Revocation is one-way and
idempotent; organization closure revokes them all. `authenticate` re-checks the creator's role and the organization's
billable access on every use, so a demoted, deactivated or removed creator, a closed or suspended organization or a
lapsed plan stops the token without a separate revocation.
"""
from datetime import timedelta
from hashlib import sha256
import re
from secrets import token_urlsafe

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from tenancy.models import AuditEvent, AuditEventType, Organization, Project
from tenancy.services import Action, require_project_action

from .models import ProjectReadToken
from .usage import UsageLimitError, require_billable_access

METHOD = "project-read-token-v1"
MAX_ACTIVE = 10
MAX_DAYS = 90
LAST_USED_GRANULARITY = timedelta(minutes=5)
PREFIX = "osr1_"
TOKEN = re.compile(r"osr1_[A-Za-z0-9_-]{43}")
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")
DISCLOSURE = ("Anyone holding this token can read this project's stored results through the read API until it "
              "expires or is revoked. It is shown once; keep it in a secret store, never in a page, link or "
              "shared document. It stops working if your owner or admin role ends.")


def _name(value):
    if type(value) is not str:
        raise ValidationError("Name the token.")
    value = value.strip()
    if not 1 <= len(value) <= 80 or any(ord(character) < 32 or ord(character) == 127 for character in value):
        raise ValidationError("Name the token in 1–80 characters.")
    return value


def _require_issuer(project, user):
    require_project_action(project=project, user=user, action=Action.CREATE_EXTERNAL_SHARE)
    try:
        require_billable_access(organization=project.organization)
    except UsageLimitError:
        raise PermissionDenied from None


def issue_token(*, project, actor, name, expires_days, request_key, request_id=""):
    name = _name(name)
    if (type(expires_days) is not int or not 1 <= expires_days <= MAX_DAYS
            or type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key)):
        raise ValidationError(f"Choose an expiry of 1–{MAX_DAYS} days and a request key.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        _require_issuer(project, actor)
        existing = ProjectReadToken.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.creator_id, existing.name) != (actor.pk, name):
                raise ValidationError("Request key belongs to a different token.")
            return existing, None  # Never replay a token after an uncertain response.
        now = timezone.now()
        if active_tokens(project, now).count() >= MAX_ACTIVE:
            raise ValidationError("Revoke an unused read token before issuing another.")
        token = PREFIX + token_urlsafe(32)
        row = ProjectReadToken.objects.create(project=project, creator=actor, name=name, request_key=request_key,
            token_digest=sha256(token.encode()).hexdigest(), expires_at=now + timedelta(days=expires_days))
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.READ_TOKEN_CREATED, request_id=request_id,
            details={"read_token_id": row.pk, "expires_at": row.expires_at.isoformat()})
        return row, token


def revoke_token(*, project, actor, token_id, request_id=""):
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        # Revoking is always allowed to an owner/admin, even when billable access has lapsed.
        require_project_action(project=project, user=actor, action=Action.CREATE_EXTERNAL_SHARE)
        row = ProjectReadToken.objects.select_for_update().filter(pk=token_id, project=project).first()
        if row is None:
            raise PermissionDenied
        if row.revoked_at is None:
            row.revoked_at = timezone.now()
            row.revoked_by = actor
            row.save()
            AuditEvent.objects.create(organization=organization, project=project, actor=actor,
                event_type=AuditEventType.READ_TOKEN_REVOKED, request_id=request_id,
                details={"read_token_id": row.pk})
        return row


def active_tokens(project, now=None):
    return ProjectReadToken.objects.filter(project=project, revoked_at__isnull=True,
                                           expires_at__gt=now or timezone.now())


def token_state(row, now=None):
    if row.revoked_at is not None:
        return "revoked"
    return "active" if row.expires_at > (now or timezone.now()) else "expired"


def authenticate(token):
    """The current token row for a presented token, or PermissionDenied (never says which check failed)."""
    if type(token) is not str or not TOKEN.fullmatch(token):
        raise PermissionDenied
    now = timezone.now()
    row = ProjectReadToken.objects.select_related("project__organization", "creator").filter(
        token_digest=sha256(token.encode()).hexdigest(), revoked_at__isnull=True, expires_at__gt=now).first()
    if row is None:
        raise PermissionDenied
    _require_issuer(row.project, row.creator)
    # Coarse last use for the token list; a queryset update, so the immutable-row guard in `save()` stays intact.
    ProjectReadToken.objects.filter(pk=row.pk).filter(
        Q(last_used_at__isnull=True) | Q(last_used_at__lt=now - LAST_USED_GRANULARITY)).update(last_used_at=now)
    return row
