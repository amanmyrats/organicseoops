"""CI-15 C15.1c1 bot-log ingest credentials (`bot-log-ingest-credential-v1`).

A manager issues a credential for one verified project origin and one log source; the token (`obl1_` + 43
URL-safe characters) is returned once and only its SHA-256 digest is stored. Replaying the same request key returns
the stored credential without a token. At most `MAX_ACTIVE` unrevoked credentials per project. Revocation is
one-way and idempotent; organization closure revokes them all. `authenticate` is what the push endpoint
(C15.1c2) calls: it re-checks the creator's manager role and the origin verification on every use, so a removed
member, a revoked verification or a dropped domain stops the credential without a separate revocation.
"""
from hashlib import sha256
import re
from secrets import token_urlsafe

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone

from tenancy.models import Organization, Project
from tenancy.services import Action, require_passive_security_scope, require_project_action

from .bot_logs import SOURCES
from .models import BotLogIngestCredential

METHOD = "bot-log-ingest-credential-v1"
MAX_ACTIVE = 5
PREFIX = "obl1_"
TOKEN = re.compile(r"obl1_[A-Za-z0-9_-]{43}")
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")
DISCLOSURE = ("Anyone holding this token can send bot-log batches for this origin to this project until it is "
              "revoked. It is shown once; store it only in your log provider's destination settings.")


def issue_credential(*, project, actor, origin, source, request_key):
    if (type(origin) is not str or not 1 <= len(origin) <= 255 or source not in SOURCES
            or type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key)):
        raise ValidationError("Choose a verified origin, a supported log source and a request key.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        # MANAGE_PROJECT plus a current, unrevoked verification of an origin the project still owns.
        verification = require_passive_security_scope(project=project, user=actor, origin=origin)
        existing = BotLogIngestCredential.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.creator_id, existing.origin, existing.source) != (actor.pk, verification.origin, source):
                raise ValidationError("Request key belongs to a different credential.")
            return existing, None  # Never replay a token after an uncertain response.
        if BotLogIngestCredential.objects.filter(project=project, revoked_at__isnull=True).count() >= MAX_ACTIVE:
            raise ValidationError("Revoke an unused ingest credential before issuing another.")
        token = PREFIX + token_urlsafe(32)
        credential = BotLogIngestCredential.objects.create(project=project, creator=actor, origin=verification.origin,
            source=source, request_key=request_key, token_digest=sha256(token.encode()).hexdigest())
        return credential, token


def revoke_credential(*, project, actor, credential_id):
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        credential = BotLogIngestCredential.objects.select_for_update().filter(pk=credential_id, project=project).first()
        if credential is None:
            raise PermissionDenied
        if credential.revoked_at is None:
            credential.revoked_at = timezone.now()
            credential.revoked_by = actor
            credential.save()
        return credential


def authenticate(token):
    """The current credential for a presented token, or PermissionDenied (never says which check failed)."""
    if type(token) is not str or not TOKEN.fullmatch(token):
        raise PermissionDenied
    credential = BotLogIngestCredential.objects.select_related("project__organization", "creator").filter(
        token_digest=sha256(token.encode()).hexdigest(), revoked_at__isnull=True).first()
    if credential is None:
        raise PermissionDenied
    require_passive_security_scope(project=credential.project, user=credential.creator, origin=credential.origin)
    return credential


def require_current_push(*, credential_id, project, actor, summary):
    """C15.1c2: a pushed job stays current only while its credential is unrevoked and still matches it exactly.

    The creator's role and origin verification are re-checked by the caller's `source_snapshot` (the job actor is the
    creator), so this adds the credential's own state: revocation, project, creator, origin and source label.
    """
    credential = BotLogIngestCredential.objects.filter(pk=credential_id, project=project, revoked_at__isnull=True).first()
    if (credential is None or credential.creator_id != actor.pk or credential.origin != summary["origin"]
            or summary.get("source", {}).get("label") != credential.source):
        raise PermissionDenied
    return credential
