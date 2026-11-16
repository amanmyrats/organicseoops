"""Project-bound read-only Bing Webmaster access by OAuth consent or a customer API key.

Credentials never return to the browser. Bing documents no revocation endpoint, so disconnect
deletes the local credential and the customer removes remote access in Bing Webmaster settings.
"""
from datetime import timedelta
from hashlib import sha256
import json
import re
import secrets
from urllib.parse import urlencode, urlsplit

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import connection, transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from tenancy.models import AuditEvent, AuditEventType, Organization, Project, normalize_origin
from tenancy.services import Action, project_has_origin, require_project_action
from .bing_models import BingWebmasterApplication, BingWebmasterGrant, BingWebmasterIntent
from .bing_transport import BingError, bing_json
from .oauth import _verified

CALLBACK = "/api/integrations/bing/oauth/callback/"
SCOPE = "webmaster.read"
# Scope string as listed in Bing's OAuth documentation; exact case is confirmed during live verification.
REQUEST_SCOPE = "Webmaster.read"
LIFETIME = timedelta(minutes=10)
REMOTE_REMOVAL = "customer_removes_access_in_bing_webmaster_settings"


@sensitive_variables()
def credential(value, *, limit=4096):
    if type(value) is not str or not 1 <= len(value) <= limit or not re.fullmatch(r"[\x21-\x7e]+", value):
        raise ValidationError("Bing credential unavailable.")
    return value


@sensitive_variables()
def _cipher():
    keys = settings.BING_WEBMASTER_ENCRYPTION_KEYS
    if not 1 <= len(keys) <= 5:
        raise BingError("credential_unavailable")
    try:
        return MultiFernet([Fernet(key.encode()) for key in keys])
    except (TypeError, ValueError):
        raise BingError("credential_unavailable") from None


@sensitive_variables()
def seal(kind, value):
    return "v1:" + _cipher().encrypt(json.dumps({"kind": kind, "value": value}, separators=(",", ":")).encode()).decode()


@sensitive_variables()
def unseal(kind, value):
    if type(value) is not str or not value.startswith("v1:") or len(value) > 16384:
        raise BingError("credential_unavailable")
    try:
        payload = json.loads(_cipher().decrypt(value[3:].encode()))
        if type(payload) is not dict or set(payload) != {"kind", "value"} or payload["kind"] != kind:
            raise ValueError
        return payload["value"]
    except (InvalidToken, ValueError, TypeError, UnicodeError, RecursionError):
        raise BingError("credential_unavailable") from None


def callback_uri(value):
    try:
        parts = urlsplit(value)
        secure = parts.scheme == "https" and bool(parts.hostname) and parts.port in {None, 443}
        local = settings.DEBUG and parts.scheme == "http" and parts.hostname in {"localhost", "127.0.0.1"} and parts.port in {None, 80, 4210, 18000}
        if (type(value) is not str or len(value) > 512 or not (secure or local) or parts.username or parts.password
            or parts.path != CALLBACK or parts.query or parts.fragment):
            raise ValueError
    except (TypeError, ValueError):
        raise ValidationError("Configure the exact Bing callback URL.") from None
    return value


def require_enabled():
    if not settings.BING_WEBMASTER_ENABLED:
        raise BingError("connector_disabled")


def lock_application():
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_advisory_xact_lock(%s)", [1740174332])


def _session(session_key):
    if type(session_key) is not str or not 16 <= len(session_key) <= 128 or not session_key.isascii():
        raise PermissionDenied
    return sha256(("bing-session-v1:" + session_key).encode()).hexdigest()


def _authority(project_id, actor, origin):
    project = Project.objects.select_related("organization").get(pk=project_id)
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if not _verified(actor) or not project_has_origin(project, origin):
        raise PermissionDenied
    return project


def _application(pk=None):
    app = BingWebmasterApplication.objects.filter(pk=pk).first() if pk else BingWebmasterApplication.objects.filter(key="primary").first()
    if app is None:
        raise BingError("application_unconfigured")
    callback_uri(app.redirect_uri)
    return app


def _require_free_origin(project, origin):
    if BingWebmasterGrant.objects.filter(project=project, origin=origin).exclude(state="revoked").exists():
        raise ValidationError("Disconnect the existing Bing access for this origin before connecting again.")


def verified_site(payload, *, origin):
    """Return Bing's own site URL string for the one verified site equal to the exact origin."""
    sites = payload.get("d") if type(payload) is dict else None
    if type(sites) is not list or len(sites) > 1000:
        raise BingError("malformed_response")
    matches = []
    for item in sites:
        if type(item) is not dict or item.get("IsVerified") is not True or type(item.get("Url")) is not str:
            continue
        try:
            if normalize_origin(item["Url"]) != origin:
                continue
        except ValidationError:
            continue
        matches.append(credential(item["Url"], limit=512))
    if len(matches) != 1:
        raise BingError("verified_property_unavailable")
    return matches[0]


@sensitive_variables()
def parse_tokens(payload, *, previous_refresh=None):
    if (type(payload) is not dict or str(payload.get("token_type", "")).lower() != "bearer"
        or type(payload.get("expires_in")) is not int or not 1 <= payload["expires_in"] <= 315360000):
        raise BingError("malformed_response")
    access = credential(payload.get("access_token"))
    refresh = credential(payload["refresh_token"]) if payload.get("refresh_token") else previous_refresh
    return {"access_token": access, "refresh_token": refresh}, timezone.now() + timedelta(seconds=payload["expires_in"])


def _delete_locally(current, *, actor, kind):
    if current.connection_id:
        from .models import IntegrationConnection
        IntegrationConnection.objects.filter(pk=current.connection_id, project_id=current.project_id).update(
            state="disconnected", credential_reference=None, updated_at=timezone.now())
    current.state, current.encrypted_credentials, current.site_url = "revoked", "", ""
    current.revoked_at, current.refresh_started_at = timezone.now(), None
    current.revision += 1
    current.save(update_fields=["state", "encrypted_credentials", "site_url", "revoked_at", "refresh_started_at", "revision", "updated_at"])
    AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id,
        actor=actor or current.actor, event_type=AuditEventType.INTEGRATION_CREDENTIAL_REVOKED,
        details={"kind": kind, "grant_id": current.pk, "credential": current.kind, "remote_access": REMOTE_REMOVAL})
    return current


@sensitive_variables()
def _activate(grant_id, *, actor, checkpoint, api_key=None, token=None, expires_at=None):
    """Bind the stored credential to the exact verified Bing site or delete it locally."""
    identity = BingWebmasterGrant.objects.values("organization_id", "project_id", "origin").get(pk=grant_id)
    try:
        payload = bing_json("GetUserSites", api_key=api_key, token=token, checkpoint=checkpoint)
        site_url = verified_site(payload, origin=identity["origin"])
    except (BingError, ValidationError, PermissionDenied):
        with transaction.atomic():
            Organization.objects.select_for_update().get(pk=identity["organization_id"])
            current = BingWebmasterGrant.objects.select_for_update().get(pk=grant_id)
            if current.state != "revoked":
                _delete_locally(current, actor=actor, kind="bing_site_verification_failed")
        raise
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=identity["organization_id"])
        Project.objects.select_for_update().get(pk=identity["project_id"])
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant_id)
        checkpoint()
        if current.state != "verifying" or current.revision != 0:
            raise PermissionDenied
        if BingWebmasterGrant.objects.filter(project_id=current.project_id, origin=current.origin, state="active").exclude(pk=current.pk).exists():
            raise ValidationError("This origin already has active Bing access.")
        current.site_url, current.state = site_url, "active"
        if expires_at is not None:
            current.expires_at = expires_at
        current.revision += 1
        current.save(update_fields=["site_url", "state", "expires_at", "revision", "updated_at"])
        AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_UPDATED,
            details={"kind": "bing_webmaster_connected", "grant_id": current.pk, "credential": current.kind})
    return current


@sensitive_variables()
def connect_api_key(*, project, actor, origin, api_key):
    require_enabled()
    origin = normalize_origin(origin)
    api_key = credential(api_key, limit=128)
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        project = _authority(project.pk, actor, origin)
        _require_free_origin(project, origin)
        grant = BingWebmasterGrant.objects.create(organization_id=project.organization_id, project=project, actor=actor,
            kind="api_key", origin=origin, encrypted_credentials=seal("api_key", api_key))
    def checkpoint():
        _authority(grant.project_id, actor, origin)
        if not BingWebmasterGrant.objects.filter(pk=grant.pk, state="verifying").exists():
            raise PermissionDenied
    return _activate(grant.pk, actor=actor, checkpoint=checkpoint, api_key=api_key)


@sensitive_variables()
def begin_consent(*, project, actor, origin, session_key):
    require_enabled()
    origin = normalize_origin(origin)
    session_digest = _session(session_key)
    state = secrets.token_urlsafe(32)
    with transaction.atomic():
        lock_application()
        app = _application()
        Organization.objects.select_for_update().get(pk=project.organization_id)
        Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        project = _authority(project.pk, actor, origin)
        now = timezone.now()
        _require_free_origin(project, origin)
        if BingWebmasterIntent.objects.filter(project=project, origin=origin, status="consumed",
                bingwebmastergrant__isnull=True, user_reported_revoked_at__isnull=True).exists():
            raise ValidationError("Resolve the unknown token exchange before starting fresh consent.")
        BingWebmasterIntent.objects.filter(project=project, actor=actor, status="pending").update(status="denied", used_at=now)
        BingWebmasterIntent.objects.create(organization_id=project.organization_id, project=project, actor=actor,
            application=app, app_revision=app.revision, origin=origin, state_digest=sha256(state.encode()).hexdigest(),
            session_digest=session_digest, expires_at=now + LIFETIME)
    # Bing documents no PKCE; the single-use state binds this browser session and project.
    return "https://www.bing.com/webmasters/OAuth/authorize?" + urlencode({"response_type": "code",
        "client_id": app.client_id, "redirect_uri": app.redirect_uri, "scope": REQUEST_SCOPE, "state": state})


@sensitive_variables()
def complete_consent(*, actor, session_key, state, callback_url, code=None, denied=False):
    if type(state) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", state):
        raise ValidationError("Bing consent is invalid or expired.")
    digest = sha256(state.encode()).hexdigest()
    identity = BingWebmasterIntent.objects.filter(state_digest=digest).values("organization_id", "project_id", "application_id").first()
    if identity is None:
        raise PermissionDenied
    if not denied:
        code = credential(code, limit=2048)
    with transaction.atomic():
        lock_application()
        app = _application(identity["application_id"])
        Organization.objects.select_for_update().get(pk=identity["organization_id"])
        Project.objects.select_for_update().get(pk=identity["project_id"])
        intent = BingWebmasterIntent.objects.select_for_update().get(state_digest=digest)
        if (intent.actor_id != actor.pk or intent.session_digest != _session(session_key) or intent.status != "pending"
            or callback_url != app.redirect_uri or app.revision != intent.app_revision):
            raise PermissionDenied
        try:
            _authority(intent.project_id, actor, intent.origin)
            usable = not denied and timezone.now() < intent.expires_at
        except PermissionDenied:
            usable = False
        client_secret = credential(unseal("application", app.encrypted_secret)) if usable else None
        intent.status = "consumed" if usable else "denied"
        intent.used_at = timezone.now()
        intent.save(update_fields=["status", "used_at"])
    if not usable:
        raise BingError("consent_denied_or_expired")

    def checkpoint():
        _authority(intent.project_id, actor, intent.origin)
        if _application(intent.application_id).revision != intent.app_revision:
            raise PermissionDenied

    payload = bing_json(form={"grant_type": "authorization_code", "code": code, "client_id": app.client_id,
        "client_secret": client_secret, "redirect_uri": app.redirect_uri}, checkpoint=checkpoint, limit=16384)
    # Retain issued material before any permission or property check can fail.
    raw_access = credential(payload.get("access_token"))
    try:
        raw_refresh = credential(payload["refresh_token"]) if payload.get("refresh_token") else None
    except ValidationError:
        raw_refresh = None
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=intent.organization_id)
        Project.objects.select_for_update().get(pk=intent.project_id)
        if BingWebmasterIntent.objects.filter(pk=intent.pk, user_reported_revoked_at__isnull=False).exists():
            raise PermissionDenied
        grant = BingWebmasterGrant.objects.create(organization_id=intent.organization_id, project_id=intent.project_id,
            actor_id=intent.actor_id, kind="oauth", intent=intent, application_id=intent.application_id, origin=intent.origin,
            encrypted_credentials=seal("tokens", {"access_token": raw_access, "refresh_token": raw_refresh}), expires_at=timezone.now())
    try:
        tokens, expiry = parse_tokens(payload)
    except (BingError, ValidationError):
        disconnect_grant(grant_id=grant.pk, actor=actor, closed=True)
        raise
    return _activate(grant.pk, actor=actor, checkpoint=checkpoint, token=tokens["access_token"], expires_at=expiry)


def disconnect_grant(*, grant_id, actor=None, expected_revision=None, closed=False):
    grant = BingWebmasterGrant.objects.get(pk=grant_id)
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=grant.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=grant.project_id)
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant_id)
        if not closed:
            require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
            if type(expected_revision) is not int or current.revision != expected_revision:
                raise ValidationError("Bing access changed; refresh before disconnecting.")
        if current.state == "revoked":
            return current
        return _delete_locally(current, actor=actor, kind="bing_webmaster_disconnected_locally")


def report_unknown_exchange_revoked(*, intent_id, actor):
    intent = BingWebmasterIntent.objects.get(pk=intent_id)
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=intent.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=intent.project_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        if not _verified(actor):
            raise PermissionDenied
        current = BingWebmasterIntent.objects.select_for_update().get(pk=intent_id)
        if (current.status != "consumed" or BingWebmasterGrant.objects.filter(intent=current).exists()
            or current.used_at > timezone.now() - LIFETIME):
            raise ValidationError("Wait for the token exchange to finish and inspect current status.")
        if current.user_reported_revoked_at is None:
            BingWebmasterIntent.objects.filter(pk=current.pk, user_reported_revoked_at__isnull=True).update(user_reported_revoked_at=timezone.now())
            AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id, actor=actor,
                event_type=AuditEventType.INTEGRATION_CREDENTIAL_REVOKED,
                details={"kind": "bing_unknown_exchange_user_reported_revoked", "intent_id": current.pk,
                    "evidence": "human_attestation_not_provider_verification"})


def delete_organization_credentials(organization, *, kind):
    """Closure/retention: Bing has no remote revocation, so local deletion is immediate."""
    for grant_id in BingWebmasterGrant.objects.filter(organization=organization).exclude(state="revoked").values_list("pk", flat=True):
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant_id)
        if current.state != "revoked":
            _delete_locally(current, actor=None, kind=kind)
