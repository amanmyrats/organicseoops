"""P14-01 WordPress publication: verified destination, least-privilege credential, exact approved revision.

Network calls never run inside a database transaction. The publication row moves to ``sending`` and
commits before the write request leaves; an unanswered write becomes ``outcome_unknown`` and blocks
another attempt for the content item until the site is searched for the attempt's unique marker.
"""
from hashlib import sha256
import html
import json
import re
import secrets
from datetime import timedelta
from urllib.parse import urlsplit

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from jobs.models import ContentRevision
from tenancy.models import AuditEvent, AuditEventType, Organization, Project, ProjectOriginVerification, normalize_origin
from tenancy.services import Action, project_has_origin, require_project_action
from .models import WordPressConnection, WordPressPublication
from .wordpress_transport import WordPressError, find_query, wordpress_request

# Capabilities that make an account broader than content authoring; such credentials are refused.
FORBIDDEN_CAPABILITIES = frozenset({
    "manage_options", "edit_users", "create_users", "delete_users", "promote_users", "list_users",
    "install_plugins", "activate_plugins", "edit_plugins", "delete_plugins", "update_plugins",
    "install_themes", "switch_themes", "edit_themes", "edit_theme_options", "delete_themes", "update_core",
    "edit_others_posts", "delete_others_posts", "edit_others_pages", "manage_network", "import", "export",
    "unfiltered_html", "unfiltered_upload",
})
# Only plain authoring roles; custom or plugin roles may carry capabilities this list cannot anticipate.
ALLOWED_ROLES = frozenset({"author", "contributor"})
MAX_PARAGRAPHS = 400
# Rejected writes that created nothing; any other failure after sending stays uncertain.
NOT_CREATED = frozenset({"authorization_unavailable", "request_rejected", "quota_limited", "egress_denied",
    "invalid_request", "invalid_publication_request", "publication_request_limit"})
REMOTE_REMOVAL = "customer_removes_application_password_in_wordpress_profile"
RECONCILE_AFTER = timedelta(minutes=2)
STALE_SENDING = timedelta(minutes=3)
STALE_QUEUED = timedelta(minutes=5)


class Superseded(Exception):
    """Another worker or decision already moved this publication; stop without recording anything."""


def require_enabled():
    if not settings.WORDPRESS_PUBLISHING_ENABLED:
        raise ValidationError("WordPress publication is not enabled on this platform.")


def normalize_site_url(value):
    """``https://host[/path]`` of one WordPress install; no credentials, query, fragment or other port."""
    if type(value) is not str or not 8 <= len(value) <= 512:
        raise ValidationError("Enter the HTTPS address of the WordPress site.")
    try:
        parts = urlsplit(value.strip())
        port = parts.port
    except ValueError:
        raise ValidationError("Enter the HTTPS address of the WordPress site.") from None
    path = parts.path.rstrip("/")
    if (parts.scheme != "https" or not parts.hostname or port not in {None, 443} or parts.query or parts.fragment
        or parts.username or parts.password or not re.fullmatch(r"(/[A-Za-z0-9._~-]{1,80}){0,4}", path)):
        raise ValidationError("Enter the HTTPS address of the WordPress site without query or credentials.")
    return f"https://{parts.hostname.lower()}{path}"


def site_origin(site_url):
    return normalize_origin("https://" + urlsplit(site_url).hostname)


@sensitive_variables()
def _cipher():
    keys = settings.WORDPRESS_ENCRYPTION_KEYS
    if not 1 <= len(keys) <= 5:
        raise ValidationError("WordPress credential encryption is not configured.")
    try:
        return MultiFernet([Fernet(key.encode()) for key in keys])
    except (TypeError, ValueError):
        raise ValidationError("WordPress credential encryption is not configured.") from None


@sensitive_variables()
def seal(username, password):
    return "v1:" + _cipher().encrypt(json.dumps({"username": username, "password": password},
        separators=(",", ":")).encode()).decode()


@sensitive_variables()
def unseal(connection):
    value = connection.encrypted_credentials
    if type(value) is not str or not value.startswith("v1:"):
        raise PermissionDenied
    try:
        payload = json.loads(_cipher().decrypt(value[3:].encode()))
        if type(payload) is not dict or set(payload) != {"username", "password"} or payload["username"] != connection.username:
            raise ValueError
        return payload["username"], payload["password"]
    except (InvalidToken, ValueError, TypeError, UnicodeError, RecursionError):
        raise PermissionDenied from None


def _verified_destination(project, site_url):
    origin = site_origin(site_url)
    if not project_has_origin(project, origin) or not ProjectOriginVerification.objects.filter(
            organization_id=project.organization_id, project=project, origin=origin,
            state=ProjectOriginVerification.State.VERIFIED, revoked_at__isnull=True).exists():
        raise PermissionDenied
    return origin


def assess_user(value):
    """Return (user id, roles, can_publish) for an authoring-only WordPress account."""
    if type(value) is not dict:
        raise WordPressError("malformed_response")
    user_id, roles, capabilities = value.get("id"), value.get("roles"), value.get("capabilities")
    if (type(user_id) is not int or user_id < 1 or type(roles) is not list or len(roles) > 20
        or any(type(role) is not str or len(role) > 60 for role in roles) or type(capabilities) is not dict):
        raise WordPressError("malformed_response")
    granted = {name for name, allowed in capabilities.items() if allowed is True}
    if not roles or not set(roles) <= ALLOWED_ROLES or granted & FORBIDDEN_CAPABILITIES:
        raise WordPressError("credential_too_broad")
    if "edit_posts" not in granted:
        raise WordPressError("credential_cannot_write_posts")
    return user_id, roles, "publish_posts" in granted


def _introspect_uuid(value):
    uuid = value.get("uuid") if type(value) is dict else None
    if type(uuid) is not str or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", uuid):
        raise WordPressError("malformed_response")
    return uuid


@sensitive_variables("password")
def connect(*, project, actor, site_url, username, password, mode):
    require_enabled()
    site_url = normalize_site_url(site_url)
    if (type(username) is not str or not re.fullmatch(r"[A-Za-z0-9 _.@-]{1,60}", username)
        or type(password) is not str or not re.fullmatch(r"[A-Za-z0-9 ]{16,64}", password)
        or mode not in WordPressConnection.Mode.values):
        raise ValidationError("Enter the WordPress username and an application password.")

    def checkpoint():
        with transaction.atomic():
            current = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
            require_project_action(project=current, user=actor, action=Action.MANAGE_PROJECT)
            _verified_destination(current, site_url)
            if WordPressConnection.objects.filter(project=current, state="active").exists():
                raise ValidationError("Disconnect the existing WordPress connection first.")
            return current

    checkpoint()
    me = wordpress_request(site_url, "me", "/wp/v2/users/me?context=edit", username=username, password=password,
        checkpoint=checkpoint)
    user_id, roles, can_publish = assess_user(me)
    uuid = _introspect_uuid(wordpress_request(site_url, "introspect", "/wp/v2/users/me/application-passwords/introspect",
        username=username, password=password, checkpoint=checkpoint))
    if mode == WordPressConnection.Mode.PUBLISH and not can_publish:
        raise WordPressError("credential_cannot_publish")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        current = checkpoint()
        connection = WordPressConnection.objects.create(organization_id=current.organization_id, project=current, actor=actor,
            site_url=site_url, username=username, encrypted_credentials=seal(username, password), wordpress_user_id=user_id,
            application_password_uuid=uuid, roles=roles[:20], can_publish=can_publish, mode=mode, verified_at=timezone.now())
        AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.pk, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_UPDATED,
            details={"kind": "wordpress_connected", "connection_id": connection.pk, "mode": mode, "can_publish": can_publish})
    return connection


def change_mode(*, connection_id, actor, expected_revision, mode):
    if mode not in WordPressConnection.Mode.values or type(expected_revision) is not int:
        raise ValidationError("Choose a publication mode for the current connection.")
    with transaction.atomic():
        connection = WordPressConnection.objects.get(pk=connection_id)
        Organization.objects.select_for_update().get(pk=connection.organization_id)
        current = WordPressConnection.objects.select_for_update().get(pk=connection_id)
        require_project_action(project=current.project, user=actor, action=Action.MANAGE_PROJECT)
        if current.state != "active" or current.revision != expected_revision:
            raise ValidationError("WordPress connection changed; refresh first.")
        if mode == "publish" and not current.can_publish:
            raise ValidationError("This WordPress account cannot publish live posts.")
        current.mode, current.revision = mode, current.revision + 1
        current.save(update_fields=["mode", "revision", "updated_at"])
        AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_UPDATED,
            details={"kind": "wordpress_mode_changed", "connection_id": current.pk, "mode": mode})
        return current


def _delete_locally(current, *, actor, evidence):
    now = timezone.now()
    WordPressPublication.objects.filter(connection=current, state="queued").update(
        state="failed", error_category="connection_disconnected", completed_at=now, updated_at=now)
    current.state, current.encrypted_credentials, current.disconnected_at = "disconnected", "", now
    current.disconnect_evidence, current.revision = evidence, current.revision + 1
    current.save(update_fields=["state", "encrypted_credentials", "disconnected_at", "disconnect_evidence", "revision", "updated_at"])
    AuditEvent.objects.create(organization_id=current.organization_id, project_id=current.project_id,
        actor=actor or current.actor, event_type=AuditEventType.INTEGRATION_CREDENTIAL_REVOKED,
        details={"kind": "wordpress_disconnected", "connection_id": current.pk, "evidence": evidence,
                 "remote_access": REMOTE_REMOVAL if evidence != "remote_application_password_deleted" else "deleted"})
    return current


@sensitive_variables("password")
def disconnect(*, connection_id, actor, expected_revision):
    """Delete the application password remotely when possible, then always delete it locally."""
    def checkpoint():
        with transaction.atomic():
            current = WordPressConnection.objects.select_for_update().get(pk=connection_id)
            require_project_action(project=current.project, user=actor, action=Action.MANAGE_PROJECT)
            if current.state != "active" or current.revision != expected_revision:
                raise ValidationError("WordPress connection changed; refresh first.")
            if WordPressPublication.objects.filter(connection=current, state="sending").exists():
                raise ValidationError("Wait for the in-flight publication to finish.")
            return current

    current = checkpoint()
    evidence = "remote_revocation_unconfirmed"
    try:
        username, password = unseal(current)
        wordpress_request(current.site_url, "revoke", "/wp/v2/users/me/application-passwords/" + current.application_password_uuid,
            username=username, password=password, checkpoint=checkpoint)
        evidence = "remote_application_password_deleted"
    except (WordPressError, PermissionDenied):
        pass
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=current.organization_id)
        return _delete_locally(checkpoint(), actor=actor, evidence=evidence)


def delete_organization_connections(organization, *, evidence):
    """Closure/retention (no network): delete stored application passwords locally."""
    for pk in WordPressConnection.objects.filter(organization=organization, state="active").values_list("pk", flat=True):
        current = WordPressConnection.objects.select_for_update().get(pk=pk)
        if current.state == "active":
            _delete_locally(current, actor=None, evidence=evidence)


def content_digest(revision):
    return sha256(json.dumps([revision.title, revision.body, revision.meta_description],
        ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def paragraphs(body):
    return [block.strip() for block in re.split(r"\n\s*\n", body.replace("\r\n", "\n")) if block.strip()]


def render(revision, marker):
    """Escaped paragraphs of the exact approved text plus the attempt marker used for reconciliation."""
    content = "\n\n".join("<p>" + html.escape(block).replace("\n", "<br>\n") + "</p>" for block in paragraphs(revision.body))
    return {"title": html.escape(revision.title), "content": f"{content}\n\n<!-- {marker} -->",
        "excerpt": html.escape(revision.meta_description)}


def approved_revision(project, revision_id):
    """The latest revision of its item, in the human-approved state; anything edited later is refused."""
    revision = ContentRevision.objects.filter(pk=revision_id, project=project).select_related("item").first()
    if revision is None:
        raise PermissionDenied
    latest = ContentRevision.objects.filter(item_id=revision.item_id, project=project).order_by("-revision").values_list("pk", flat=True).first()
    if latest != revision.pk or revision.state != "approved" or not revision.reviewed_revision_id or not revision.body.strip():
        raise ValidationError("Only the latest human-approved revision can be published.")
    if len(paragraphs(revision.body)) > MAX_PARAGRAPHS:
        raise ValidationError("The approved text has more than 400 paragraphs; it is never published truncated.")
    return revision


def preview(*, project, actor, revision_id):
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    revision = approved_revision(project, revision_id)
    return {"revision_id": revision.pk, "item_id": revision.item_id, "revision": revision.revision, "title": revision.title,
        "excerpt": revision.meta_description, "paragraphs": paragraphs(revision.body), "content_sha256": content_digest(revision),
        "approved_at": revision.approved_at.isoformat(), "rendering": "escaped_paragraphs_plus_hidden_marker_comment"}


def _previous_post(connection, revision):
    """The post an earlier confirmed attempt for the same content item created on this exact site."""
    return WordPressPublication.objects.filter(project=connection.project, connection__site_url=connection.site_url,
        content_revision__item_id=revision.item_id, state__in=["succeeded", "reconciled_found"],
        provider_post_id__isnull=False).order_by("-pk").values_list("provider_post_id", flat=True).first()


def queue_publication(*, project, actor, connection_id, connection_revision, revision_id, target_status, request_key, confirm_live):
    require_enabled()
    if (type(connection_id) is not int or type(connection_revision) is not int or type(revision_id) is not int
        or target_status not in WordPressPublication.Status.values or type(confirm_live) is not bool
        or type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}", request_key)):
        raise ValidationError("Choose a connection, an approved revision and a target status.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        existing = WordPressPublication.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.actor_id != actor.pk or existing.connection_id != connection_id
                or existing.content_revision_id != revision_id or existing.target_status != target_status):
                raise ValidationError("Request key belongs to another publication.")
            return existing
        connection = WordPressConnection.objects.select_for_update().filter(pk=connection_id, project=project).first()
        if connection is None:
            raise PermissionDenied
        if connection.state != "active" or connection.revision != connection_revision:
            raise ValidationError("WordPress connection changed; refresh first.")
        _verified_destination(project, connection.site_url)
        if target_status == "publish" and (connection.mode != "publish" or not connection.can_publish or not confirm_live):
            raise ValidationError("Live publication needs a publishing connection and explicit confirmation.")
        revision = approved_revision(project, revision_id)
        if WordPressPublication.objects.filter(project=project, content_revision__item_id=revision.item_id,
                state__in=WordPressPublication.UNRESOLVED).exists():
            raise ValidationError("Reconcile the earlier attempt for this content before another one.")
        target = _previous_post(connection, revision)
        publication = WordPressPublication.objects.create(organization_id=project.organization_id, project=project,
            connection=connection, connection_revision=connection.revision, content_revision=revision,
            content_sha256=content_digest(revision), actor=actor, request_key=request_key,
            marker="seoops-" + secrets.token_hex(16), target_status=target_status,
            operation="update" if target else "create", target_post_id=target)
        transaction.on_commit(lambda: dispatch(publication.pk))
        return publication


def dispatch(publication_id):
    from .tasks import publish_wordpress_task
    try:
        publish_wordpress_task.apply_async(args=[publication_id], queue="default")
    except Exception:  # Broker unavailable: the row stays queued, nothing was sent, recovery re-dispatches it.
        pass


def _recheck(publication_id, *, expected_state):
    """Locked current authority: actor, connection, destination, exact approved text. Caller holds a transaction."""
    publication = WordPressPublication.objects.get(pk=publication_id)
    Organization.objects.select_for_update().get(pk=publication.organization_id)
    current = WordPressPublication.objects.select_for_update().select_related("project", "connection", "content_revision").get(pk=publication_id)
    if current.state != expected_state:
        raise Superseded
    require_enabled()
    require_project_action(project=current.project, user=current.actor, action=Action.APPROVE)
    connection = WordPressConnection.objects.select_for_update().get(pk=current.connection_id)
    if connection.state != "active" or connection.revision != current.connection_revision:
        raise PermissionDenied
    _verified_destination(current.project, connection.site_url)
    if current.target_status == "publish" and (connection.mode != "publish" or not connection.can_publish):
        raise PermissionDenied
    revision = approved_revision(current.project, current.content_revision_id)
    if content_digest(revision) != current.content_sha256:
        raise ValidationError("Approved text changed.")
    return current, connection, revision


def _finish(publication_id, *, state, error="", post=None):
    with transaction.atomic():
        current = WordPressPublication.objects.select_for_update().get(pk=publication_id)
        if state not in WordPressPublication.TRANSITIONS[current.state]:
            return current
        current.state, current.error_category, current.completed_at = state, error[:48], timezone.now()
        if post:
            current.provider_post_id, current.provider_status = post["id"], post["status"]
            current.provider_link, current.provider_modified_at = post["link"], post["modified"]
        try:
            current.save()
        except ValidationError:
            # The write already happened; an unusual provider link must not turn a created post into "unknown".
            current.provider_link, current.provider_modified_at = "", ""
            current.save()
        return current


def _post(value, site_url):
    if type(value) is not dict or type(value.get("id")) is not int or value["id"] < 1 or type(value.get("status")) is not str:
        raise WordPressError("malformed_response")
    link = value.get("link")
    try:
        same_site = type(link) is str and len(link) <= 1024 and urlsplit(link).scheme == "https" and (
            urlsplit(link).hostname or "").lower() == urlsplit(site_url).hostname
    except ValueError:
        same_site = False
    modified = value.get("modified_gmt")
    return {"id": value["id"], "status": value["status"][:16], "link": link if same_site else "",
        "modified": modified[:32] if type(modified) is str else ""}


@sensitive_variables("password")
def execute_publication(publication_id):
    try:
        with transaction.atomic():
            publication, connection, revision = _recheck(publication_id, expected_state="queued")
            WordPressPublication.objects.filter(pk=publication.pk).update(dispatched_at=timezone.now())
            username, password = unseal(connection)
    except (Superseded, ObjectDoesNotExist):
        return False
    except (ValidationError, PermissionDenied):
        _finish(publication_id, state="failed", error="authority_or_approval_changed")
        return False
    sent = {"value": False}

    def checkpoint():
        # The transport calls this only before sending.
        with transaction.atomic():
            _recheck(publication_id, expected_state="queued")

    def before_send():
        # Committed before any request byte leaves: a crash after this point is an unknown outcome, never a retry.
        with transaction.atomic():
            current, _connection, _revision = _recheck(publication_id, expected_state="queued")
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    payload = {**render(revision, publication.marker), "status": publication.target_status}
    operation = publication.operation
    path = "/wp/v2/posts" if operation == "create" else f"/wp/v2/posts/{publication.target_post_id}"
    try:
        value = wordpress_request(connection.site_url, operation, path, username=username, password=password,
            checkpoint=checkpoint, payload=payload, before_send=before_send)
        post = _post(value, connection.site_url)
    except Superseded:
        if not sent["value"]:
            return False
        _finish(publication_id, state="outcome_unknown", error="request_outcome_unknown")
        return False
    except (WordPressError, PermissionDenied, ValidationError, ObjectDoesNotExist) as error:
        category = getattr(error, "category", "authority_unavailable")
        if not sent["value"]:
            _finish(publication_id, state="failed", error=category)
        elif category in NOT_CREATED:
            _finish(publication_id, state="failed", error=category)
        else:
            _finish(publication_id, state="outcome_unknown", error=category)
        return False
    _finish(publication_id, state="succeeded", post=post)
    return True


@sensitive_variables("password")
def reconcile(*, publication_id, actor):
    """Search the site for the attempt marker: exactly one match is found, none is absent, more stays unknown."""
    with transaction.atomic():
        publication = WordPressPublication.objects.select_related("connection", "project").get(pk=publication_id)
        require_project_action(project=publication.project, user=actor, action=Action.APPROVE)
        if publication.state != "outcome_unknown" or publication.sent_at > timezone.now() - RECONCILE_AFTER:
            raise ValidationError("Wait for the attempt to settle before reconciling.")
        connection = WordPressConnection.objects.filter(project=publication.project, state="active",
            site_url=publication.connection.site_url).first()
        if connection is None:
            raise ValidationError("Reconnect this WordPress site to search for the attempt.")
        require_enabled()
        _verified_destination(publication.project, connection.site_url)
        username, password = unseal(connection)

    def checkpoint():
        current = WordPressPublication.objects.select_related("project").get(pk=publication_id)
        require_enabled()
        require_project_action(project=current.project, user=actor, action=Action.APPROVE)
        _verified_destination(current.project, connection.site_url)
        if current.state != "outcome_unknown" or not WordPressConnection.objects.filter(pk=connection.pk, state="active").exists():
            raise ValidationError("Publication or connection changed.")

    found = wordpress_request(connection.site_url, "find", find_query(publication.marker), username=username,
        password=password, checkpoint=checkpoint)
    if type(found) is not list or len(found) > 5:
        raise WordPressError("malformed_response")
    matches = [row for row in found if type(row) is dict and type(row.get("content")) is dict
               and type(row["content"].get("raw")) is str and f"<!-- {publication.marker} -->" in row["content"]["raw"]]
    if len(matches) > 1:
        raise WordPressError("duplicate_posts_found")
    with transaction.atomic():
        current = WordPressPublication.objects.select_for_update().get(pk=publication_id)
        if current.state != "outcome_unknown":
            return current
        if matches:
            post = _post(matches[0], connection.site_url)
            current.state, current.provider_post_id, current.provider_status = "reconciled_found", post["id"], post["status"]
            current.provider_link, current.provider_modified_at = post["link"], post["modified"]
        else:
            current.state = "reconciled_absent"
        current.reconciled_by, current.reconciled_at, current.completed_at = actor, timezone.now(), timezone.now()
        current.save()
        return current


def recover_publications(*, limit=20):
    """Stale queued attempts (nothing sent) are re-dispatched; stale sending attempts become unknown, never retried."""
    now = timezone.now()
    stale = list(WordPressPublication.objects.filter(state="sending", sent_at__lt=now - STALE_SENDING)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in stale:
        _finish(pk, state="outcome_unknown", error="request_outcome_unknown")
    queued = list(WordPressPublication.objects.filter(state="queued", created_at__lt=now - STALE_QUEUED)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in queued:
        dispatch(pk)
    return {"unknown": len(stale), "redispatched": len(queued)}


def publication_payload(row):
    return {"id": row.pk, "connection_id": row.connection_id, "site_url": row.connection.site_url,
        "content_revision_id": row.content_revision_id, "item_id": row.content_revision.item_id,
        "title": row.content_revision.title, "target_status": row.target_status, "operation": row.operation,
        "state": row.state, "error_category": row.error_category, "provider_post_id": row.provider_post_id,
        "provider_status": row.provider_status or None, "provider_link": row.provider_link or None,
        "provider_modified_at": row.provider_modified_at or None, "content_sha256": row.content_sha256,
        "created_at": row.created_at.isoformat(), "sent_at": row.sent_at.isoformat() if row.sent_at else None,
        "completed_at": row.completed_at.isoformat() if row.completed_at else None,
        "can_reconcile": row.state == "outcome_unknown" and row.sent_at is not None
            and row.sent_at <= timezone.now() - RECONCILE_AFTER}
