"""D463 website API publication: staff-assigned connector, verified site origin, exact approved revision, drafts only.

Network calls never run inside a database transaction. A publication row moves to ``sending`` and commits
before the create request leaves; an unanswered write becomes ``outcome_unknown`` and blocks another attempt
for the content item until the site is searched for the attempt's unique source-language slug.
"""
from hashlib import sha256
import json
import re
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
from .site_api_document import PUBLISHABLE_KINDS, build_document, document_digest, quality_checks
from .site_api_models import SiteApiAssignment, SiteApiConnector, SiteApiPublication
from .site_api_transport import SiteApiError, find_query, site_api_request

# Remote accounts allowed to author drafts; staff or superuser logins are refused as too broad.
ALLOWED_ROLES = frozenset({"blogger", "seo"})
CONTRACT_VERSION = 2
NOT_CREATED = frozenset({"authorization_unavailable", "request_rejected", "quota_limited", "egress_denied",
    "invalid_request", "invalid_publication_request", "publication_request_limit"})
RECONCILE_AFTER = timedelta(minutes=2)
STALE_SENDING = timedelta(minutes=3)
STALE_QUEUED = timedelta(minutes=5)


class Superseded(Exception):
    """Another worker or decision already moved this publication; stop without recording anything."""


def require_enabled():
    if not settings.SITE_API_PUBLISHING_ENABLED:
        raise ValidationError("Website API publication is not enabled on this platform.")


def normalize_api_base(value):
    """``https://host[/path]`` of one API base; no credentials, query, fragment or other port."""
    if type(value) is not str or not 8 <= len(value) <= 512:
        raise ValidationError("Enter the HTTPS API base address.")
    try:
        parts = urlsplit(value.strip())
        port = parts.port
    except ValueError:
        raise ValidationError("Enter the HTTPS API base address.") from None
    path = parts.path.rstrip("/")
    if (parts.scheme != "https" or not parts.hostname or port not in {None, 443} or parts.query or parts.fragment
        or parts.username or parts.password or not re.fullmatch(r"(/[A-Za-z0-9._~-]{1,80}){0,4}", path)):
        raise ValidationError("Enter the HTTPS API base address without query or credentials.")
    return f"https://{parts.hostname.lower()}{path}"


def normalize_site_origin(value):
    origin = normalize_origin(value)
    if not origin.startswith("https://"):
        raise ValidationError("Enter the public HTTPS website origin.")
    return origin


@sensitive_variables()
def _cipher():
    keys = settings.SITE_API_ENCRYPTION_KEYS
    if not 1 <= len(keys) <= 5:
        raise ValidationError("Website API credential encryption is not configured.")
    try:
        return MultiFernet([Fernet(key.encode()) for key in keys])
    except (TypeError, ValueError):
        raise ValidationError("Website API credential encryption is not configured.") from None


@sensitive_variables()
def seal(email, password):
    return "v1:" + _cipher().encrypt(json.dumps({"email": email, "password": password},
        separators=(",", ":")).encode()).decode()


@sensitive_variables()
def unseal(connector):
    value = connector.encrypted_credentials
    if type(value) is not str or not value.startswith("v1:"):
        raise PermissionDenied
    try:
        payload = json.loads(_cipher().decrypt(value[3:].encode()))
        if type(payload) is not dict or set(payload) != {"email", "password"} or payload["email"] != connector.login_email:
            raise ValueError
        return payload["email"], payload["password"]
    except (InvalidToken, ValueError, TypeError, UnicodeError, RecursionError):
        raise PermissionDenied from None


@sensitive_variables("password", "value")
def _login(connector, checkpoint):
    """One short-lived access token for this request; tokens are never stored."""
    email, password = unseal(connector)
    value = site_api_request(connector.api_base_url, "token", "/auth/integration-token/",
        payload={"email": email, "password": password}, checkpoint=checkpoint)
    access, user = value.get("access"), value.get("user")
    if type(access) is not str or type(user) is not dict:
        raise SiteApiError("malformed_response")
    return access, user


def assess_user(user):
    role = user.get("role")
    if type(role) is not str or user.get("is_staff") is not False or user.get("is_superuser") not in {False, None}:
        raise SiteApiError("credential_too_broad")
    if role not in ALLOWED_ROLES or user.get("is_active") is False:
        raise SiteApiError("credential_cannot_author")
    return role


def assess_structure(value):
    languages = [row.get("value") for row in value.get("languages", []) if type(row) is dict] if type(
        value.get("languages")) is list else []
    if value.get("version") != CONTRACT_VERSION:
        raise SiteApiError("unsupported_contract")
    if not 1 <= len(languages) <= 8 or any(type(code) is not str or not re.fullmatch(r"[a-z]{2}", code) for code in languages):
        raise SiteApiError("malformed_response")
    return languages


def verify_connector(*, connector_id, actor):
    """Staff check: login is a narrow editorial account and the site serves the supported contract."""
    from providers.services import _require_permission
    _require_permission(actor, "publishing.change_siteapiconnector")
    with transaction.atomic():
        connector = SiteApiConnector.objects.select_for_update().get(pk=connector_id)
        revision = connector.revision

    def checkpoint():
        if SiteApiConnector.objects.filter(pk=connector_id, revision=revision).count() != 1:
            raise ValidationError("Connector changed during verification.")

    error, role, languages = "", "", []
    try:
        token, user = _login(connector, checkpoint)
        role = assess_user(user)
        languages = assess_structure(site_api_request(connector.api_base_url, "structure", "/blogs/authoring/structure/",
            token=token, checkpoint=checkpoint))
    except SiteApiError as failure:
        error = failure.category
    except PermissionDenied:
        error = "credential_unreadable"
    with transaction.atomic():
        current = SiteApiConnector.objects.select_for_update().get(pk=connector_id)
        if current.revision != revision:
            raise ValidationError("Connector changed during verification.")
        if error:
            current.verification_error = error[:48]
            SiteApiConnector.objects.filter(pk=current.pk).update(verification_error=current.verification_error,
                updated_at=timezone.now())
        else:
            SiteApiConnector.objects.filter(pk=current.pk).update(verified_revision=revision, verified_at=timezone.now(),
                remote_role=role[:40], languages=languages, verification_error="", updated_at=timezone.now())
        AuditEvent.objects.create(actor=actor, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
            details={"kind": "site_api_verified" if not error else "site_api_verification_failed",
                     "connector_id": current.pk, "revision": revision, "error": error})
        return SiteApiConnector.objects.get(pk=current.pk)


def assign(*, connector_id, organization_id, actor, note=""):
    from providers.services import _require_permission
    _require_permission(actor, "publishing.add_siteapiassignment")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=organization_id)
        connector = SiteApiConnector.objects.select_for_update().get(pk=connector_id)
        if organization.closed_at is not None:
            raise ValidationError("Closed organizations cannot receive connectors.")
        if SiteApiAssignment.objects.filter(connector=connector, organization=organization, revoked_at__isnull=True).exists():
            raise ValidationError("This connector is already assigned to the organization.")
        row = SiteApiAssignment.objects.create(connector=connector, organization=organization, note=note[:200], assigned_by=actor)
        AuditEvent.objects.create(organization_id=organization.pk, actor=actor, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
            details={"kind": "site_api_assigned", "connector_id": connector.pk, "assignment_id": row.pk})
        return row


def revoke_assignment(*, assignment_id, actor, reason="staff_revoked"):
    from providers.services import _require_permission
    _require_permission(actor, "publishing.change_siteapiassignment")
    with transaction.atomic():
        row = SiteApiAssignment.objects.select_for_update().get(pk=assignment_id)
        if row.revoked_at is not None:
            return row
        _revoke(row, actor=actor, reason=reason)
        return row


def _revoke(row, *, actor, reason):
    now = timezone.now()
    SiteApiPublication.objects.filter(assignment=row, state="queued").update(
        state="failed", error_category="assignment_revoked", completed_at=now, updated_at=now)
    row.revoked_at, row.revoked_by, row.revoke_reason = now, actor, reason[:48]
    row.save()
    AuditEvent.objects.create(organization_id=row.organization_id, actor=actor, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
        details={"kind": "site_api_assignment_revoked", "connector_id": row.connector_id, "assignment_id": row.pk, "reason": reason})


def revoke_organization_assignments(organization, *, reason):
    """Closure/retention (no network): the organization loses every assigned connector."""
    for row in SiteApiAssignment.objects.select_for_update().filter(organization=organization, revoked_at__isnull=True):
        _revoke(row, actor=None, reason=reason)


def _verified_destination(project, connector):
    origin = connector.site_url
    if not project_has_origin(project, origin) or not ProjectOriginVerification.objects.filter(
            organization_id=project.organization_id, project=project, origin=origin,
            state=ProjectOriginVerification.State.VERIFIED, revoked_at__isnull=True).exists():
        raise PermissionDenied
    return origin


def connector_status(project, assignment):
    """Why an assigned connector can or cannot serve this project right now."""
    connector = assignment.connector
    if connector.state != SiteApiConnector.State.ACTIVE:
        return "connector_disabled"
    if not connector.usable:
        return "connector_unverified"
    try:
        _verified_destination(project, connector)
    except PermissionDenied:
        return "site_origin_unverified"
    return "ready"


def _assignment(project, connector_id, *, lock=False):
    rows = SiteApiAssignment.objects.select_related("connector").filter(
        organization_id=project.organization_id, connector_id=connector_id, revoked_at__isnull=True)
    row = (rows.select_for_update() if lock else rows).first()
    if row is None:
        raise PermissionDenied
    if connector_status(project, row) != "ready":
        raise ValidationError("This website connector is not ready for the project.")
    return row


def content_digest(revision):
    return sha256(json.dumps([revision.title, revision.body, revision.meta_description, revision.kind],
        ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def approved_revision(project, revision_id):
    """The latest revision of its item, in the human-approved state; anything edited later is refused."""
    revision = ContentRevision.objects.filter(pk=revision_id, project=project).first()
    if revision is None:
        raise PermissionDenied
    latest = ContentRevision.objects.filter(item_id=revision.item_id, project=project).order_by("-revision").values_list("pk", flat=True).first()
    if latest != revision.pk or revision.state != "approved" or not revision.reviewed_revision_id or not revision.body.strip():
        raise ValidationError("Only the latest human-approved revision can be published.")
    if revision.kind not in PUBLISHABLE_KINDS:
        raise ValidationError("Only blog articles and article refreshes go to a website blog.")
    return revision


def prepare(*, project, actor, connector_id, revision_id, package):
    """Exact document and deterministic checks; nothing leaves the platform."""
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    if type(connector_id) is not int or type(revision_id) is not int:
        raise ValidationError("Choose a connector and an approved revision.")
    assignment = _assignment(project, connector_id)
    revision = approved_revision(project, revision_id)
    document, package = build_document(revision, package, assignment.connector.languages)
    return {"connector_id": assignment.connector_id, "revision_id": revision.pk, "document": document,
            "document_sha256": document_digest(document), "content_sha256": content_digest(revision),
            "checks": quality_checks(document, assignment.connector.site_url), "package": package}


def validate_remote(*, project, actor, connector_id, revision_id, package):
    """The site's own write-free validator: projected readiness, or its field errors."""
    require_enabled()
    require_project_action(project=project, user=actor, action=Action.APPROVE)
    prepared = prepare(project=project, actor=actor, connector_id=connector_id, revision_id=revision_id, package=package)
    connector = SiteApiConnector.objects.get(pk=connector_id)

    def checkpoint():
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        _assignment(project, connector_id)

    token, user = _login(connector, checkpoint)
    assess_user(user)
    try:
        value = site_api_request(connector.api_base_url, "validate", "/blogs/authoring/posts/validate/", token=token,
            payload=prepared["document"], checkpoint=checkpoint)
    except SiteApiError as error:
        if error.category != "request_rejected":
            raise
        return {**prepared, "valid": False, "errors": error.details, "translation_readiness": {}}
    if value.get("valid") is not True or value.get("saved") is not False:
        raise SiteApiError("malformed_response")
    return {**prepared, "valid": True, "errors": [], "translation_readiness": _readiness(value.get("translation_readiness"))}


def _readiness(value):
    if type(value) is not dict:
        return {}
    return {code: {"status": row.get("status") if type(row.get("status")) is str else "unknown",
                   "missing": len(row.get("missing")) if type(row.get("missing")) is list else 0}
            for code, row in list(value.items())[:8] if type(code) is str and re.fullmatch(r"[a-z]{2}", code) and type(row) is dict}


def _previous_post(project, connector, revision):
    return SiteApiPublication.objects.filter(project=project, connector=connector, content_revision__item_id=revision.item_id,
        state__in=["succeeded", "reconciled_found"]).values_list("provider_post_id", flat=True).first()


def queue_publication(*, project, actor, connector_id, connector_revision, revision_id, package, request_key):
    require_enabled()
    if (type(connector_id) is not int or type(connector_revision) is not int or type(revision_id) is not int
        or type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}", request_key)):
        raise ValidationError("Choose a connector, an approved revision and publication details.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        existing = SiteApiPublication.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.actor_id != actor.pk or existing.connector_id != connector_id
                or existing.content_revision_id != revision_id):
                raise ValidationError("Request key belongs to another publication.")
            return existing
        assignment = _assignment(project, connector_id, lock=True)
        connector = SiteApiConnector.objects.select_for_update().get(pk=connector_id)
        if connector.revision != connector_revision:
            raise ValidationError("Website connector changed; refresh first.")
        revision = approved_revision(project, revision_id)
        document, package = build_document(revision, package, connector.languages)
        if SiteApiPublication.objects.filter(project=project, content_revision__item_id=revision.item_id,
                state__in=SiteApiPublication.UNRESOLVED).exists():
            raise ValidationError("Reconcile the earlier attempt for this content before another one.")
        if _previous_post(project, connector, revision):
            raise ValidationError("This content already has a draft on the site; edit it there.")
        publication = SiteApiPublication.objects.create(organization_id=project.organization_id, project=project,
            connector=connector, connector_revision=connector.revision, assignment=assignment, content_revision=revision,
            content_sha256=content_digest(revision), document=document, document_sha256=document_digest(document),
            source_language=package["language"], canonical_slug=package["slugs"][package["language"]],
            actor=actor, request_key=request_key)
        transaction.on_commit(lambda: dispatch(publication.pk))
        return publication


def dispatch(publication_id):
    from .tasks import publish_site_api_task
    try:
        publish_site_api_task.apply_async(args=[publication_id], queue="default")
    except Exception:  # Broker unavailable: the row stays queued, nothing was sent, recovery re-dispatches it.
        pass


def _recheck(publication_id, *, expected_state):
    """Locked current authority: actor, assignment, connector, destination, exact approved text."""
    publication = SiteApiPublication.objects.get(pk=publication_id)
    Organization.objects.select_for_update().get(pk=publication.organization_id)
    current = SiteApiPublication.objects.select_for_update().select_related("project", "connector").get(pk=publication_id)
    if current.state != expected_state:
        raise Superseded
    require_enabled()
    require_project_action(project=current.project, user=current.actor, action=Action.APPROVE)
    assignment = _assignment(current.project, current.connector_id, lock=True)
    if assignment.pk != current.assignment_id or assignment.connector.revision != current.connector_revision:
        raise PermissionDenied
    revision = approved_revision(current.project, current.content_revision_id)
    if content_digest(revision) != current.content_sha256 or document_digest(current.document) != current.document_sha256:
        raise ValidationError("Approved text changed.")
    return current, assignment.connector


def _finish(publication_id, *, state, error="", details=(), post=None):
    with transaction.atomic():
        current = SiteApiPublication.objects.select_for_update().get(pk=publication_id)
        if state not in SiteApiPublication.TRANSITIONS[current.state]:
            return current
        current.state, current.error_category, current.completed_at = state, error[:48], timezone.now()
        current.remote_errors = list(details)[:20]
        if post:
            current.provider_post_id, current.provider_admin_path = post["id"], post["admin_path"]
            current.translation_readiness = post["readiness"]
        current.save()
        return current


def _post(value):
    if type(value) is not dict or type(value.get("id")) is not int or value["id"] < 1:
        raise SiteApiError("malformed_response")
    admin = value.get("admin_url")
    admin_path = admin if type(admin) is str and re.fullmatch(r"/admin/[A-Za-z0-9/_-]{1,200}", admin) else ""
    return {"id": value["id"], "admin_path": admin_path, "readiness": _readiness(value.get("translation_readiness"))}


@sensitive_variables("token")
def execute_publication(publication_id):
    try:
        with transaction.atomic():
            publication, connector = _recheck(publication_id, expected_state="queued")
            SiteApiPublication.objects.filter(pk=publication.pk).update(dispatched_at=timezone.now())
    except (Superseded, ObjectDoesNotExist):
        return False
    except (ValidationError, PermissionDenied):
        _finish(publication_id, state="failed", error="authority_or_approval_changed")
        return False
    sent = {"value": False}

    def checkpoint():
        with transaction.atomic():
            _recheck(publication_id, expected_state="queued")

    def before_send():
        # Committed before any request byte leaves: a crash after this point is an unknown outcome, never a retry.
        with transaction.atomic():
            current, _connector = _recheck(publication_id, expected_state="queued")
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    try:
        token, user = _login(connector, checkpoint)
        assess_user(user)
        value = site_api_request(connector.api_base_url, "create", "/blogs/authoring/posts/", token=token,
            payload=publication.document, checkpoint=checkpoint, before_send=before_send)
        post = _post(value)
    except Superseded:
        if not sent["value"]:
            return False
        _finish(publication_id, state="outcome_unknown", error="request_outcome_unknown")
        return False
    except (SiteApiError, PermissionDenied, ValidationError, ObjectDoesNotExist) as error:
        category = getattr(error, "category", "authority_unavailable")
        details = getattr(error, "details", ())
        if not sent["value"] or category in NOT_CREATED:
            _finish(publication_id, state="failed", error=category, details=details)
        else:
            _finish(publication_id, state="outcome_unknown", error=category)
        return False
    _finish(publication_id, state="succeeded", post=post)
    return True


@sensitive_variables("token")
def reconcile(*, publication_id, actor):
    """Search the site for the attempt's unique slug: one exact match is found, none is absent."""
    with transaction.atomic():
        publication = SiteApiPublication.objects.select_related("project", "connector").get(pk=publication_id)
        require_project_action(project=publication.project, user=actor, action=Action.APPROVE)
        if publication.state != "outcome_unknown" or publication.sent_at > timezone.now() - RECONCILE_AFTER:
            raise ValidationError("Wait for the attempt to settle before reconciling.")
        require_enabled()
        connector = _assignment(publication.project, publication.connector_id).connector

    def checkpoint():
        current = SiteApiPublication.objects.select_related("project").get(pk=publication_id)
        require_enabled()
        require_project_action(project=current.project, user=actor, action=Action.APPROVE)
        _assignment(current.project, current.connector_id)
        if current.state != "outcome_unknown":
            raise ValidationError("Publication changed.")

    token, user = _login(connector, checkpoint)
    assess_user(user)
    found = site_api_request(connector.api_base_url, "find", find_query(publication.canonical_slug), token=token,
        checkpoint=checkpoint)
    rows = found.get("results")
    if type(rows) is not list or len(rows) > 5:
        raise SiteApiError("malformed_response")
    matches = [row for row in rows if type(row) is dict and type(row.get("translations")) is list and any(
        type(item) is dict and item.get("language") == publication.source_language and item.get("slug") == publication.canonical_slug
        for item in row["translations"])]
    if len(matches) > 1:
        raise SiteApiError("duplicate_posts_found")
    with transaction.atomic():
        current = SiteApiPublication.objects.select_for_update().get(pk=publication_id)
        if current.state != "outcome_unknown":
            return current
        if matches:
            post = _post(matches[0])
            current.state, current.provider_post_id = "reconciled_found", post["id"]
            current.provider_admin_path, current.translation_readiness = post["admin_path"], post["readiness"]
        else:
            current.state = "reconciled_absent"
        current.reconciled_by, current.reconciled_at, current.completed_at = actor, timezone.now(), timezone.now()
        current.save()
        return current


def recover_publications(*, limit=20):
    """Stale queued attempts (nothing sent) are re-dispatched; stale sending attempts become unknown, never retried."""
    now = timezone.now()
    stale = list(SiteApiPublication.objects.filter(state="sending", sent_at__lt=now - STALE_SENDING)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in stale:
        _finish(pk, state="outcome_unknown", error="request_outcome_unknown")
    queued = list(SiteApiPublication.objects.filter(state="queued", created_at__lt=now - STALE_QUEUED)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in queued:
        dispatch(pk)
    return {"unknown": len(stale), "redispatched": len(queued)}


def publication_payload(row):
    admin_link = row.connector.site_url + row.provider_admin_path if row.provider_admin_path else None
    return {"id": row.pk, "connector_id": row.connector_id, "connector_name": row.connector.name,
        "site_url": row.connector.site_url, "content_revision_id": row.content_revision_id,
        "item_id": row.content_revision.item_id, "title": row.content_revision.title, "source_language": row.source_language,
        "canonical_slug": row.canonical_slug, "state": row.state, "error_category": row.error_category,
        "remote_errors": row.remote_errors, "provider_post_id": row.provider_post_id, "admin_link": admin_link,
        "translation_readiness": row.translation_readiness, "document_sha256": row.document_sha256,
        "created_at": row.created_at.isoformat(), "sent_at": row.sent_at.isoformat() if row.sent_at else None,
        "completed_at": row.completed_at.isoformat() if row.completed_at else None,
        "can_reconcile": row.state == "outcome_unknown" and row.sent_at is not None
            and row.sent_at <= timezone.now() - RECONCILE_AFTER}
