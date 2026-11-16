"""P14-02 Meta consent and Page connection: one Facebook Page (and its linked Instagram account) per project.

The long-lived user token is kept only to revoke the app authorization at disconnect; the Page token is used for
native scheduling and first-party insights. Network calls never run inside a database transaction.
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
from django.db import connection as db_connection, transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.oauth import _verified
from tenancy.models import AuditEvent, AuditEventType, Organization, Project
from tenancy.services import Action, require_project_action
from .meta_models import MetaApplication, MetaConnection, MetaIntent, SocialSchedule
from .meta_transport import MetaError, graph_request

CALLBACK = "/api/publishing/meta/oauth/callback/"
# Least-privilege scopes for Page scheduling and first-party insights; exact names need live app review.
SCOPES = ("pages_show_list", "pages_read_engagement", "pages_manage_posts", "read_insights",
          "instagram_basic", "instagram_manage_insights")
LIFETIME = timedelta(minutes=10)
REMOTE_REMOVAL = "customer_removes_app_in_facebook_business_integrations"


def callback_uri(value):
    try:
        parts = urlsplit(value)
        secure = parts.scheme == "https" and bool(parts.hostname) and parts.port in {None, 443}
        local = settings.DEBUG and parts.scheme == "http" and parts.hostname in {"localhost", "127.0.0.1"} and parts.port in {None, 80, 4210, 18000}
        if (type(value) is not str or len(value) > 512 or not (secure or local) or parts.username or parts.password
            or parts.path != CALLBACK or parts.query or parts.fragment):
            raise ValueError
    except (TypeError, ValueError):
        raise ValidationError("Configure the exact Meta callback URL.") from None
    return value


def require_enabled():
    if not settings.META_SOCIAL_ENABLED:
        raise MetaError("connector_disabled")


def lock_application():
    with db_connection.cursor() as cursor:
        cursor.execute("SELECT pg_advisory_xact_lock(%s)", [1740174414])


@sensitive_variables()
def _cipher():
    keys = settings.META_ENCRYPTION_KEYS
    if not 1 <= len(keys) <= 5:
        raise MetaError("credential_unavailable")
    try:
        return MultiFernet([Fernet(key.encode()) for key in keys])
    except (TypeError, ValueError):
        raise MetaError("credential_unavailable") from None


@sensitive_variables()
def seal(kind, value):
    return "v1:" + _cipher().encrypt(json.dumps({"kind": kind, "value": value}, separators=(",", ":")).encode()).decode()


@sensitive_variables()
def unseal(kind, value):
    if type(value) is not str or not value.startswith("v1:") or len(value) > 16384:
        raise MetaError("credential_unavailable")
    try:
        payload = json.loads(_cipher().decrypt(value[3:].encode()))
        if type(payload) is not dict or set(payload) != {"kind", "value"} or payload["kind"] != kind:
            raise ValueError
        return payload["value"]
    except (InvalidToken, ValueError, TypeError, UnicodeError, RecursionError):
        raise MetaError("credential_unavailable") from None


def token(value):
    if type(value) is not str or not re.fullmatch(r"[A-Za-z0-9_.|-]{20,1024}", value):
        raise MetaError("malformed_response")
    return value


def _session(session_key):
    if type(session_key) is not str or not 16 <= len(session_key) <= 128 or not session_key.isascii():
        raise PermissionDenied
    return sha256(("meta-session-v1:" + session_key).encode()).hexdigest()


def application(pk=None):
    app = MetaApplication.objects.filter(pk=pk).first() if pk else MetaApplication.objects.filter(key="primary").first()
    if app is None:
        raise MetaError("application_unconfigured")
    callback_uri(app.redirect_uri)
    return app


def app_secret(app):
    return unseal("application", app.encrypted_secret)


def _authority(project_id, actor):
    project = Project.objects.select_related("organization").get(pk=project_id)
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if not _verified(actor):
        raise PermissionDenied
    return project


def begin_consent(*, project, actor, session_key):
    require_enabled()
    session_digest = _session(session_key)
    state = secrets.token_urlsafe(32)
    with transaction.atomic():
        lock_application()
        app = application()
        Organization.objects.select_for_update().get(pk=project.organization_id)
        Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        project = _authority(project.pk, actor)
        if MetaConnection.objects.filter(project=project, state__in=["selecting", "active"]).exists():
            raise ValidationError("Disconnect the existing Meta connection first.")
        now = timezone.now()
        MetaIntent.objects.filter(project=project, actor=actor, status="pending").update(status="denied", used_at=now)
        MetaIntent.objects.create(organization_id=project.organization_id, project=project, actor=actor, application=app,
            app_revision=app.revision, state_digest=sha256(state.encode()).hexdigest(), session_digest=session_digest,
            expires_at=now + LIFETIME)
    return f"https://www.facebook.com/{app.graph_version}/dialog/oauth?" + urlencode({"client_id": app.app_id,
        "redirect_uri": app.redirect_uri, "state": state, "response_type": "code", "scope": ",".join(SCOPES)})


def _candidates(payload):
    rows = payload.get("data")
    if type(rows) is not list or len(rows) > 50:
        raise MetaError("malformed_response")
    pages = []
    for row in rows:
        if type(row) is not dict or type(row.get("id")) is not str or not re.fullmatch(r"[0-9]{1,32}", row["id"]):
            continue
        tasks = row.get("tasks") if type(row.get("tasks")) is list else []
        instagram = row.get("instagram_business_account") if type(row.get("instagram_business_account")) is dict else {}
        pages.append({"id": row["id"], "name": str(row.get("name", ""))[:200], "access_token": row.get("access_token"),
            "tasks": sorted(task for task in tasks if type(task) is str and re.fullmatch(r"[A-Z_]{1,32}", task))[:20],
            "instagram_user_id": instagram.get("id") if type(instagram.get("id")) is str and re.fullmatch(r"[0-9]{1,32}", instagram["id"]) else "",
            "instagram_username": str(instagram.get("username", ""))[:60] if instagram.get("id") else ""})
    return pages


ACCOUNT_FIELDS = "id,name,access_token,tasks,instagram_business_account{id,username}"


@sensitive_variables("code", "secret", "short", "long_lived")
def complete_consent(*, actor, session_key, state, callback_url, code=None, denied=False):
    if type(state) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", state):
        raise ValidationError("Meta consent is invalid or expired.")
    digest = sha256(state.encode()).hexdigest()
    identity = MetaIntent.objects.filter(state_digest=digest).values("organization_id", "project_id", "application_id").first()
    if identity is None:
        raise PermissionDenied
    if not denied and (type(code) is not str or not re.fullmatch(r"[A-Za-z0-9_#.-]{8,2048}", code)):
        raise ValidationError("Meta consent is invalid or expired.")
    with transaction.atomic():
        lock_application()
        app = application(identity["application_id"])
        Organization.objects.select_for_update().get(pk=identity["organization_id"])
        Project.objects.select_for_update().get(pk=identity["project_id"])
        intent = MetaIntent.objects.select_for_update().get(state_digest=digest)
        if (intent.actor_id != actor.pk or intent.session_digest != _session(session_key) or intent.status != "pending"
            or callback_url != app.redirect_uri or app.revision != intent.app_revision):
            raise PermissionDenied
        try:
            _authority(intent.project_id, actor)
            usable = not denied and timezone.now() < intent.expires_at
        except PermissionDenied:
            usable = False
        secret = app_secret(app) if usable else None
        intent.status, intent.used_at = ("consumed" if usable else "denied"), timezone.now()
        intent.save(update_fields=["status", "used_at"])
    if not usable:
        raise MetaError("consent_denied_or_expired")

    def checkpoint():
        _authority(intent.project_id, actor)
        if application(intent.application_id).revision != intent.app_revision:
            raise PermissionDenied

    version = app.graph_version
    short = token(graph_request(version, "token", "/oauth/access_token", params={"client_id": app.app_id,
        "redirect_uri": app.redirect_uri, "client_secret": secret, "code": code}, checkpoint=checkpoint).get("access_token"))
    long_lived = token(graph_request(version, "token", "/oauth/access_token", params={"grant_type": "fb_exchange_token",
        "client_id": app.app_id, "client_secret": secret, "fb_exchange_token": short}, checkpoint=checkpoint).get("access_token"))
    # Retain the issued user token first so disconnect can revoke it even if a later read fails.
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=intent.organization_id)
        project = Project.objects.select_for_update().get(pk=intent.project_id)
        if MetaConnection.objects.filter(project=project, state__in=["selecting", "active"]).exists():
            raise ValidationError("Another Meta connection was created meanwhile.")
        connection = MetaConnection.objects.create(organization_id=intent.organization_id, project=project, actor=actor,
            intent=intent, application=app, encrypted_credentials=seal("tokens", {"user_token": long_lived}))
    try:
        granted = graph_request(version, "permissions", "/me/permissions", token=long_lived, app_secret=secret, checkpoint=checkpoint)
        scopes = sorted(row["permission"] for row in granted.get("data", []) if type(row) is dict
            and row.get("status") == "granted" and type(row.get("permission")) is str and row["permission"] in SCOPES)
        pages = _candidates(graph_request(version, "accounts", "/me/accounts", params={"fields": ACCOUNT_FIELDS, "limit": "50"},
            token=long_lived, app_secret=secret, checkpoint=checkpoint))
        if not pages:
            raise MetaError("no_manageable_pages")
    except (MetaError, PermissionDenied, ValueError, TypeError, KeyError):
        disconnect(connection_id=connection.pk, actor=actor, expected_revision=connection.revision, closed=True)
        raise MetaError("page_access_unavailable") from None
    with transaction.atomic():
        current = MetaConnection.objects.select_for_update().get(pk=connection.pk)
        current.candidates = [{key: page[key] for key in ("id", "name", "tasks", "instagram_username")} for page in pages]
        current.granted_scopes, current.revision = scopes, current.revision + 1
        current.save(update_fields=["candidates", "granted_scopes", "revision", "updated_at"])
        return current


@sensitive_variables("secret", "tokens")
def select_page(*, connection_id, actor, expected_revision, page_id):
    require_enabled()
    if type(page_id) is not str or not re.fullmatch(r"[0-9]{1,32}", page_id) or type(expected_revision) is not int:
        raise ValidationError("Choose one offered Facebook Page.")
    current = MetaConnection.objects.select_related("application").get(pk=connection_id)

    def checkpoint():
        _authority(current.project_id, actor)
        if not MetaConnection.objects.filter(pk=connection_id, state="selecting", revision=expected_revision).exists():
            raise ValidationError("Meta connection changed; refresh first.")

    checkpoint()
    if page_id not in {row.get("id") for row in current.candidates}:
        raise ValidationError("Choose one offered Facebook Page.")
    app = current.application
    secret, tokens = app_secret(app), unseal("tokens", current.encrypted_credentials)
    pages = {page["id"]: page for page in _candidates(graph_request(app.graph_version, "accounts", "/me/accounts",
        params={"fields": ACCOUNT_FIELDS, "limit": "50"}, token=tokens["user_token"], app_secret=secret, checkpoint=checkpoint))}
    page = pages.get(page_id)
    if page is None or "CREATE_CONTENT" not in page["tasks"] and "ANALYZE" not in page["tasks"]:
        raise MetaError("page_access_unavailable")
    page_token = token(page["access_token"])
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=current.organization_id)
        checkpoint()
        row = MetaConnection.objects.select_for_update().get(pk=connection_id)
        row.page_id, row.page_name, row.page_tasks = page["id"], page["name"], page["tasks"]
        row.instagram_user_id, row.instagram_username = page["instagram_user_id"], page["instagram_username"]
        row.encrypted_credentials = seal("tokens", {"user_token": tokens["user_token"], "page_token": page_token})
        row.state, row.verified_at, row.candidates, row.revision = "active", timezone.now(), [], row.revision + 1
        row.save()
        AuditEvent.objects.create(organization_id=row.organization_id, project_id=row.project_id, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_UPDATED,
            details={"kind": "meta_page_connected", "connection_id": row.pk, "tasks": row.page_tasks,
                     "instagram": bool(row.instagram_user_id)})
        return row


def _delete_locally(current, *, actor, evidence):
    now = timezone.now()
    SocialSchedule.objects.filter(connection=current, state="queued").update(
        state="failed", error_category="connection_disconnected", completed_at=now, updated_at=now)
    current.state, current.encrypted_credentials, current.disconnected_at = "disconnected", "", now
    current.disconnect_evidence, current.candidates, current.revision = evidence, [], current.revision + 1
    current.save(update_fields=["state", "encrypted_credentials", "disconnected_at", "disconnect_evidence", "candidates",
                                "revision", "updated_at"])
    AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id,
        actor=actor or current.actor, event_type=AuditEventType.INTEGRATION_CREDENTIAL_REVOKED,
        details={"kind": "meta_disconnected", "connection_id": current.pk, "evidence": evidence,
                 "remote_access": "revoked" if evidence == "remote_app_authorization_revoked" else REMOTE_REMOVAL})
    return current


@sensitive_variables("secret", "tokens")
def disconnect(*, connection_id, actor, expected_revision, closed=False):
    """Revoke the app authorization at Meta when possible, then always delete the tokens locally."""
    def checkpoint():
        with transaction.atomic():
            row = MetaConnection.objects.select_for_update().get(pk=connection_id)
            if not closed:
                require_project_action(project=row.project, user=actor, action=Action.MANAGE_PROJECT)
            if row.state == "disconnected" or row.revision != expected_revision:
                raise ValidationError("Meta connection changed; refresh first.")
            if SocialSchedule.objects.filter(connection=row, state="sending").exists():
                raise ValidationError("Wait for the in-flight schedule request to finish.")
            return row

    current = checkpoint()
    evidence = "remote_revocation_unconfirmed"
    try:
        tokens = unseal("tokens", current.encrypted_credentials)
        secret = app_secret(current.application)
        result = graph_request(current.application.graph_version, "revoke", "/me/permissions", token=tokens["user_token"],
            app_secret=secret, checkpoint=checkpoint, before_send=lambda: None)
        if result.get("success") is True:
            evidence = "remote_app_authorization_revoked"
    except (MetaError, KeyError, TypeError):
        pass
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=current.organization_id)
        return _delete_locally(checkpoint(), actor=actor, evidence=evidence)


def delete_organization_connections(organization, *, evidence):
    """Closure/retention (no network): delete stored Meta tokens locally."""
    for pk in MetaConnection.objects.filter(organization=organization, state__in=["selecting", "active"]).values_list("pk", flat=True):
        current = MetaConnection.objects.select_for_update().get(pk=pk)
        if current.state != "disconnected":
            _delete_locally(current, actor=None, evidence=evidence)


def connection_payload(row):
    return {"id": row.pk, "state": row.state, "revision": row.revision, "page_id": row.page_id or None,
        "page_name": row.page_name or None, "page_tasks": row.page_tasks, "instagram_user_id": row.instagram_user_id or None,
        "instagram_username": row.instagram_username or None, "granted_scopes": row.granted_scopes,
        "candidates": row.candidates if row.state == "selecting" else [],
        "can_schedule": row.state == "active" and "CREATE_CONTENT" in row.page_tasks,
        "can_read_insights": row.state == "active" and "ANALYZE" in row.page_tasks,
        "verified_at": row.verified_at.isoformat() if row.verified_at else None,
        "disconnected_at": row.disconnected_at.isoformat() if row.disconnected_at else None,
        "disconnect_evidence": row.disconnect_evidence or None}
