"""C11.1b: project webhook endpoints and explicit, approval-bound sends of one exact message.

Nothing here runs on a schedule or a state change. A manager previews the message, approves its exact sha256 for one
endpoint, and the platform sends those stored bytes once. Network calls never run inside a database transaction: the
row moves to ``sending`` and commits before the request leaves, so a crash afterwards is ``unknown``, never a retry.
Recovery only closes stale rows (``sending`` -> ``unknown``, ``queued`` -> ``failed``); it never sends.
"""
from datetime import timedelta
from hashlib import sha256
import secrets

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action

from .models import ActionReview, Finding, Opportunity
from .send_to import action_message, canonical_body, delivery_key, finding_message
from .send_to_models import SendToDelivery, SendToWebhook
from .send_to_transport import SendToError, post_webhook

MAX_ACTIVE_WEBHOOKS = 10
QUEUED_TTL = timedelta(minutes=5)  # an approval that could not start in time is dropped, never sent late
STALE_SENDING = timedelta(minutes=2)


class Superseded(Exception):
    """Another worker or decision already moved this delivery; stop without recording anything."""


@sensitive_variables()
def _cipher():
    keys = settings.SEND_TO_ENCRYPTION_KEYS
    if not 1 <= len(keys) <= 5:
        raise ValidationError("Webhook secret encryption is not configured on this platform.")
    try:
        return MultiFernet([Fernet(key.encode()) for key in keys])
    except (TypeError, ValueError):
        raise ValidationError("Webhook secret encryption is not configured on this platform.") from None


@sensitive_variables("secret")
def seal(secret):
    return "v1:" + _cipher().encrypt(secret.encode()).decode()


@sensitive_variables()
def unseal(webhook):
    value = webhook.encrypted_secret
    if type(value) is not str or not value.startswith("v1:"):
        raise PermissionDenied
    try:
        return _cipher().decrypt(value[3:].encode()).decode()
    except (InvalidToken, ValueError, TypeError, UnicodeError):
        raise PermissionDenied from None


def message_digest(message):
    return sha256(canonical_body(message)).hexdigest()


@sensitive_variables("secret")
def create_webhook(*, project, actor, name, url):
    """Returns the endpoint and its signing secret; the secret is never readable again."""
    if type(name) is not str or type(url) is not str:
        raise ValidationError("Name the endpoint and enter its https:// address.")
    secret = secrets.token_urlsafe(32)
    sealed = seal(secret)
    with transaction.atomic():
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        if SendToWebhook.objects.filter(project=project, state="active").count() >= MAX_ACTIVE_WEBHOOKS:
            raise ValidationError("Disable an endpoint before adding another one.")
        webhook = SendToWebhook.objects.create(project=project, name=name.strip(), url=url, encrypted_secret=sealed,
                                               created_by=actor)
    return webhook, secret


def disable_webhook(*, project, actor, webhook_id):
    """Disabled for good; approved deliveries that have not started are dropped."""
    with transaction.atomic():
        # Organization first, the same order as queue_delivery and the worker (organization -> delivery -> endpoint).
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project =Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        webhook = SendToWebhook.objects.select_for_update().filter(pk=webhook_id, project=project).first()
        if webhook is None:
            raise PermissionDenied
        if webhook.state == "active":
            _disable(webhook, actor=actor, reason="endpoint_disabled")
        return webhook


def _disable(webhook, *, actor, reason):
    now = timezone.now()
    SendToDelivery.objects.filter(webhook=webhook, state="queued").update(
        state="failed", error_category=reason, completed_at=now, updated_at=now)
    webhook.state, webhook.disabled_by, webhook.disabled_at = "disabled", actor, now
    webhook.revision += 1
    webhook.save()


def close_organization_deliveries(organization):
    """Closure (no network): every endpoint is disabled and unstarted approvals are dropped."""
    for webhook in SendToWebhook.objects.select_for_update().filter(project__organization=organization, state="active"):
        _disable(webhook, actor=None, reason="organization_closed")


def source_message(project, source_type, source_id):
    """The current message for one Finding (with its latest review) or the current revision of one Action."""
    if source_type not in ("finding", "action") or type(source_id) is not int or source_id < 1:
        raise ValidationError("Choose a finding or an action of this project.")
    if source_type == "finding":
        finding = Finding.objects.filter(pk=source_id, project=project).first()
        if finding is None:
            raise PermissionDenied
        review = Opportunity.objects.filter(project=project, finding=finding).order_by("-revision").first()
        return finding_message(project, finding, review)
    action = ActionReview.objects.filter(pk=source_id, project=project).first()
    if action is None:
        raise PermissionDenied
    latest = ActionReview.objects.filter(project=project, action_id=action.action_id).order_by("-revision").first()
    if latest.pk != action.pk:
        raise ValidationError("Only the action's current revision can be sent.")
    return action_message(project, action)


def preview(*, project, actor, source_type, source_id):
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    message = source_message(project, source_type, source_id)
    return {"message": message, "message_sha256": message_digest(message),
            "body_bytes": len(canonical_body(message))}


def queue_delivery(*, project, actor, source_type, source_id, webhook_id, message_sha256, resend_of=None):
    """One approved send. The same approval again (a double click, a retried request) returns the same delivery."""
    if (type(webhook_id) is not int or type(message_sha256) is not str or len(message_sha256) != 64
            or resend_of is not None and type(resend_of) is not int):
        raise ValidationError("Choose an endpoint and approve the previewed message.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        webhook = SendToWebhook.objects.select_for_update().filter(pk=webhook_id, project=project).first()
        if webhook is None:
            raise PermissionDenied
        if webhook.state != "active":
            raise ValidationError("This endpoint is disabled.")
        message = source_message(project, source_type, source_id)
        if message_digest(message) != message_sha256:
            raise ValidationError("The message changed since the preview; preview it again.")
        attempt, destination = 1, f"webhook:{webhook.pk}"
        if resend_of is not None:
            prior = SendToDelivery.objects.select_for_update().filter(
                pk=resend_of, project=project, webhook=webhook, message_sha256=message_sha256).first()
            if prior is None or prior.state not in SendToDelivery.RESENDABLE:
                raise ValidationError("Only a failed or unknown delivery of this message can be re-sent.")
            again = SendToDelivery.objects.filter(retry_of=prior.pk).first()
            if again is not None:
                return again
            attempt, destination = prior.attempt + 1, f"webhook:{webhook.pk}:attempt:{prior.attempt + 1}"
        key = delivery_key(project, message, destination)
        existing = SendToDelivery.objects.filter(delivery_key=key).first()
        if existing is not None:
            return existing
        try:
            with transaction.atomic():
                delivery = SendToDelivery.objects.create(
                    project=project, webhook=webhook, webhook_revision=webhook.revision, destination=destination,
                    attempt=attempt, retry_of=resend_of, delivery_key=key, source_type=source_type,
                    source_id=source_id, message=message, message_sha256=message_sha256, actor=actor)
        except IntegrityError:
            return SendToDelivery.objects.get(delivery_key=key)
        transaction.on_commit(lambda: dispatch(delivery.pk))
        return delivery


def dispatch(delivery_id):
    from .tasks import send_to_webhook_task
    try:
        send_to_webhook_task.apply_async(args=[delivery_id], queue="default")
    except Exception:  # Broker unavailable: the row stays queued, nothing was sent, recovery drops it.
        pass


def _recheck(delivery_id):
    """Locked current authority: actor still a manager, endpoint unchanged, stored bytes intact, approval fresh."""
    delivery = SendToDelivery.objects.get(pk=delivery_id)
    Organization.objects.select_for_update().get(pk=delivery.project.organization_id)
    current = SendToDelivery.objects.select_for_update().select_related("project", "webhook").get(pk=delivery_id)
    if current.state != "queued":
        raise Superseded
    require_project_action(project=current.project, user=current.actor, action=Action.MANAGE_PROJECT)
    webhook = SendToWebhook.objects.select_for_update().get(pk=current.webhook_id, project_id=current.project_id)
    if webhook.state != "active" or webhook.revision != current.webhook_revision:
        raise PermissionDenied
    if message_digest(current.message) != current.message_sha256:
        raise ValidationError("Stored message changed.")
    if current.created_at < timezone.now() - QUEUED_TTL:
        raise ValidationError("The approval expired before it could be sent.")
    return current, webhook


def _finish(delivery_id, *, state, status_class="", error=""):
    with transaction.atomic():
        current = SendToDelivery.objects.select_for_update().get(pk=delivery_id)
        if state not in SendToDelivery.TRANSITIONS[current.state]:
            return current
        current.state, current.status_class, current.error_category = state, status_class, error[:48]
        current.completed_at = timezone.now()
        current.save()
        return current


@sensitive_variables("secret")
def execute_delivery(delivery_id):
    try:
        with transaction.atomic():
            delivery, webhook = _recheck(delivery_id)
            secret = unseal(webhook)
    except (Superseded, ObjectDoesNotExist):
        return False
    except ValidationError as error:
        expired = "expired" in " ".join(error.messages)
        _finish(delivery_id, state="failed", error="approval_expired" if expired else "message_changed")
        return False
    except PermissionDenied:
        _finish(delivery_id, state="failed", error="authority_or_endpoint_changed")
        return False
    sent = {"value": False}

    def checkpoint():
        with transaction.atomic():
            _recheck(delivery_id)

    def before_send():
        with transaction.atomic():
            current, _webhook = _recheck(delivery_id)
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    try:
        state, status_class, error = post_webhook(webhook.url, canonical_body(delivery.message), secret=secret,
            delivery_id=delivery.pk, checkpoint=checkpoint, before_send=before_send)
    except Superseded:
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        return False
    except SendToError as failure:
        _finish(delivery_id, state="unknown" if sent["value"] or failure.sent else "failed",
                status_class=failure.status_class, error=failure.category)
        return False
    except (PermissionDenied, ValidationError, ObjectDoesNotExist):
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        else:
            _finish(delivery_id, state="failed", error="authority_or_endpoint_changed")
        return False
    _finish(delivery_id, state=state, status_class=status_class, error=error)
    return state == "sent"


def recover_deliveries(*, limit=50):
    """Never sends: stale sending rows become unknown and stale queued approvals are dropped."""
    now = timezone.now()
    stale = list(SendToDelivery.objects.filter(state="sending", sent_at__lt=now - STALE_SENDING)
                 .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in stale:
        _finish(pk, state="unknown", error="request_outcome_unknown")
    queued = list(SendToDelivery.objects.filter(state="queued", created_at__lt=now - QUEUED_TTL)
                  .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in queued:
        _finish(pk, state="failed", error="approval_expired")
    return {"unknown": len(stale), "expired": len(queued)}


def webhook_payload(row):
    """Host only: the full address can carry a token."""
    return {"id": row.pk, "name": row.name, "host": row.host, "state": row.state, "revision": row.revision,
            "created_at": row.created_at.isoformat(),
            "disabled_at": row.disabled_at.isoformat() if row.disabled_at else None}


def delivery_payload(row):
    return {"id": row.pk, "webhook_id": row.webhook_id, "webhook_name": row.webhook.name, "host": row.webhook.host,
            "source_type": row.source_type, "source_id": row.source_id, "title": row.message.get("title", ""),
            "message_sha256": row.message_sha256, "attempt": row.attempt, "retry_of": row.retry_of,
            "state": row.state, "status_class": row.status_class, "error_category": row.error_category,
            "created_at": row.created_at.isoformat(), "sent_at": row.sent_at.isoformat() if row.sent_at else None,
            "completed_at": row.completed_at.isoformat() if row.completed_at else None,
            "can_resend": row.state in SendToDelivery.RESENDABLE and row.webhook.state == "active"
                          and not SendToDelivery.objects.filter(retry_of=row.pk).exists()}
