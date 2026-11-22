"""C11.1b: project webhook endpoints and explicit, approval-bound sends of one exact message.

Nothing here runs on a schedule or a state change. A manager previews the message, approves its exact sha256 for one
endpoint, and the platform sends those stored bytes once. Network calls never run inside a database transaction: the
row moves to ``sending`` and commits before the request leaves, so a crash afterwards is ``unknown``, never a retry.
Recovery only closes stale rows (``sending`` -> ``unknown``, ``queued`` -> ``failed``); it never sends.

C11.1c2: the other destination is a GitHub issue, opened through an issues-purpose repository grant as that grant's
own GitHub user, so only the person who connected it can approve a send. What is approved and hashed is the rendered
issue (``send_to.issue_message``); the stored title/body are sent exactly once.

C11.2b: a Trello card through a task tool, created with the tool creator's own token, so only that person sends with
it; the approved card (``send_to.trello_card_message``) is sent exactly once. C11.2c: a Jira Cloud issue the same way,
with the creator's own email/API token (``send_to.jira_issue_message``, its ADF built at send time).
"""
from datetime import timedelta
from hashlib import sha256
import json
import secrets

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.repository_models import RepositoryGrant
from integrations.repository_oauth import grant_current, unseal as unseal_grant
from integrations.repository_transport import RepositoryError, github_request, issue_receipt
from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action

from .models import ActionReview, Finding, Opportunity
from .send_to import (action_message, canonical_body, delivery_key, finding_message, issue_message,
                      jira_issue_message, trello_card_message)
from .send_to_models import SendToDelivery, SendToTaskTool, SendToWebhook
from .send_to_transport import (JIRA_REFUSALS, TRELLO_REFUSALS, SendToError, create_jira_issue, create_trello_card,
                                post_webhook)

MAX_ACTIVE_WEBHOOKS = 10
QUEUED_TTL = timedelta(minutes=5)  # an approval that could not start in time is dropped, never sent late
STALE_SENDING = timedelta(minutes=2)
# After the request left, only these clearly mean "no issue was created"; anything else is unknown, never retried.
ISSUE_REFUSALS = frozenset({"authorization_unavailable", "quota_limited"})
TASK_REFUSALS = frozenset(TRELLO_REFUSALS.values()) | frozenset(JIRA_REFUSALS.values())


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


def _disable(destination, *, actor, reason):
    """A webhook endpoint or a task tool: queued sends to it are dropped, then it is disabled for good."""
    now = timezone.now()
    field = "task_tool" if isinstance(destination, SendToTaskTool) else "webhook"
    SendToDelivery.objects.filter(**{field: destination}, state="queued").update(
        state="failed", error_category=reason, completed_at=now, updated_at=now)
    destination.state, destination.disabled_by, destination.disabled_at = "disabled", actor, now
    destination.revision += 1
    destination.save()


MAX_ACTIVE_TASK_TOOLS = 10


@sensitive_variables("credentials", "checked")
def create_task_tool(*, project, actor, kind, name, credentials, site="", project_key="", issue_type_id="", list_id=""):
    """C11.2: a Jira Cloud project or Trello list with the actor's own sealed credentials; nothing is called here."""
    from .send_to import task_tool_credentials, task_tool_target
    if type(name) is not str:
        raise ValidationError("Name the destination.")
    target = task_tool_target(kind, site=site, project_key=project_key, issue_type_id=issue_type_id, list_id=list_id)
    checked = task_tool_credentials(kind, credentials)
    sealed = seal(json.dumps(checked, sort_keys=True, separators=(",", ":")))
    with transaction.atomic():
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        if SendToTaskTool.objects.filter(project=project, state="active").count() >= MAX_ACTIVE_TASK_TOOLS:
            raise ValidationError("Disable a Jira or Trello destination before adding another one.")
        return SendToTaskTool.objects.create(project=project, kind=kind, name=name.strip(), **target,
                                             encrypted_credentials=sealed, created_by=actor)


def disable_task_tool(*, project, actor, task_tool_id):
    """Disabled for good; approved sends that have not started are dropped."""
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        tool = SendToTaskTool.objects.select_for_update().filter(pk=task_tool_id, project=project).first() \
            if type(task_tool_id) is int else None
        if tool is None:
            raise PermissionDenied
        if tool.state == "active":
            _disable(tool, actor=actor, reason="destination_disabled")
        return tool


@sensitive_variables()
def unseal_task_tool(tool):
    """The tool's credentials for its sender only; never logged, returned or exported."""
    value = tool.encrypted_credentials
    if type(value) is not str or not value.startswith("v1:"):
        raise PermissionDenied
    try:
        return json.loads(_cipher().decrypt(value[3:].encode()).decode())
    except (InvalidToken, ValueError, TypeError, UnicodeError):
        raise PermissionDenied from None


def close_organization_deliveries(organization):
    """Closure (no network): every endpoint and task tool is disabled and unstarted approvals are dropped."""
    for webhook in SendToWebhook.objects.select_for_update().filter(project__organization=organization, state="active"):
        _disable(webhook, actor=None, reason="organization_closed")
    for tool in SendToTaskTool.objects.select_for_update().filter(project__organization=organization, state="active"):
        _disable(tool, actor=None, reason="organization_closed")
    now = timezone.now()
    SendToDelivery.objects.filter(project__organization=organization, state="queued").update(
        state="failed", error_category="organization_closed", completed_at=now, updated_at=now)


def _issues_grant(project, grant_id, *, lock=False):
    """This project's issues-purpose repository grant; any other id (another project, a code grant) is not found."""
    if type(grant_id) is not int or grant_id < 1:
        raise ValidationError("Choose a repository connected for issues.")
    rows = RepositoryGrant.objects.select_related("application", "consent", "actor")
    if lock:
        rows = rows.select_for_update(of=("self",))
    grant = rows.filter(pk=grant_id, project=project, application__key="issues").first()
    if grant is None:
        raise PermissionDenied
    return grant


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


def _task_tool(project, task_tool_id, *, lock=False):
    """This project's Jira/Trello destination; any other id is not found."""
    if type(task_tool_id) is not int or task_tool_id < 1:
        raise ValidationError("Choose a Jira or Trello destination of this project.")
    rows = SendToTaskTool.objects.select_for_update() if lock else SendToTaskTool.objects
    tool = rows.filter(pk=task_tool_id, project=project).first()
    if tool is None:
        raise PermissionDenied
    return tool


def task_message(tool, message):
    """The exact card or issue a person approves for this tool; its hash is what is approved and sent."""
    return trello_card_message(message) if tool.kind == SendToTaskTool.Kind.TRELLO else jira_issue_message(message)


# Kinds with a sender (Trello C11.2b, Jira C11.2c); any other kind is previewed but never queued or sent.
SENDABLE_TASK_TOOLS = frozenset({SendToTaskTool.Kind.TRELLO, SendToTaskTool.Kind.JIRA})


def preview(*, project, actor, source_type, source_id, github_grant_id=None, task_tool_id=None):
    """The exact message; with `github_grant_id` or `task_tool_id`, the exact rendered issue or card."""
    if github_grant_id is not None and task_tool_id is not None:
        raise ValidationError("Choose one destination to preview.")
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    message = source_message(project, source_type, source_id)
    if github_grant_id is not None:
        _issues_grant(project, github_grant_id)
        message = issue_message(message)
    tool = _task_tool(project, task_tool_id) if task_tool_id is not None else None
    if tool is not None:
        message = task_message(tool, message)
    shown = {"message": message, "message_sha256": message_digest(message), "body_bytes": len(canonical_body(message))}
    if github_grant_id is not None:
        shown["issue"] = {"title": message["title"], "body": message["body"]}
    if tool is not None:
        shown["task"] = {"kind": tool.kind, "title": message["title"], "body": message["body"],
                         **({"note": message["note"]} if "note" in message else {})}
    return shown


def queue_delivery(*, project, actor, source_type, source_id, message_sha256, webhook_id=None, github_grant_id=None,
                   task_tool_id=None, resend_of=None):
    """One approved send. The same approval again (a double click, a retried request) returns the same delivery."""
    chosen = [value for value in (webhook_id, github_grant_id, task_tool_id) if value is not None]
    github, task = github_grant_id is not None, task_tool_id is not None
    if (len(chosen) != 1 or type(chosen[0]) is not int
            or type(message_sha256) is not str or len(message_sha256) != 64
            or resend_of is not None and type(resend_of) is not int):
        raise ValidationError("Choose one destination and approve the previewed message.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        if task:
            tool = _task_tool(project, task_tool_id, lock=True)
            if tool.state != "active":
                raise ValidationError("This destination is disabled.")
            if tool.created_by_id != actor.pk:
                raise ValidationError("Only the person who added this destination can send with it, "
                                      "because the card or issue is created with their own token.")
            if tool.kind not in SENDABLE_TASK_TOOLS:
                raise ValidationError("Sending to this destination is not available.")
            message = task_message(tool, source_message(project, source_type, source_id))
            prefix, target = f"{tool.kind}:{tool.pk}", {"task_tool": tool, "task_tool_revision": tool.revision}
        elif github:
            grant = _issues_grant(project, github_grant_id, lock=True)
            if grant.actor_id != actor.pk:
                raise ValidationError("Only the person who connected this repository can open issues with it, "
                                      "because GitHub shows them as the author.")
            if not grant_current(grant, purpose="issues"):
                raise ValidationError("Reconnect this repository for issues before sending.")
            message = issue_message(source_message(project, source_type, source_id))
            prefix, target = f"github:{grant.pk}", {"github_grant": grant, "github_grant_revision": grant.revision}
        else:
            webhook = SendToWebhook.objects.select_for_update().filter(pk=webhook_id, project=project).first()
            if webhook is None:
                raise PermissionDenied
            if webhook.state != "active":
                raise ValidationError("This endpoint is disabled.")
            message = source_message(project, source_type, source_id)
            prefix, target = f"webhook:{webhook.pk}", {"webhook": webhook, "webhook_revision": webhook.revision}
        if message_digest(message) != message_sha256:
            raise ValidationError("The message changed since the preview; preview it again.")
        attempt, destination = 1, prefix
        if resend_of is not None:
            same_destination = ({"task_tool": target["task_tool"]} if task else
                                {"github_grant": target["github_grant"]} if github else {"webhook": target["webhook"]})
            prior = SendToDelivery.objects.select_for_update().filter(
                pk=resend_of, project=project, message_sha256=message_sha256, **same_destination).first()
            if prior is None or prior.state not in SendToDelivery.RESENDABLE:
                raise ValidationError("Only a failed or unknown delivery of this message can be re-sent.")
            again = SendToDelivery.objects.filter(retry_of=prior.pk).first()
            if again is not None:
                return again
            attempt, destination = prior.attempt + 1, f"{prefix}:attempt:{prior.attempt + 1}"
        key = delivery_key(project, message, destination)
        existing = SendToDelivery.objects.filter(delivery_key=key).first()
        if existing is not None:
            return existing
        try:
            with transaction.atomic():
                delivery = SendToDelivery.objects.create(
                    project=project, destination=destination, **target,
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
    # The endpoint is locked on its own below: a nullable join can't be locked with FOR UPDATE (C11.1c2).
    current = SendToDelivery.objects.select_for_update().select_related("project").get(pk=delivery_id)
    if current.state != "queued":
        raise Superseded
    require_project_action(project=current.project, user=current.actor, action=Action.MANAGE_PROJECT)
    webhook = SendToWebhook.objects.select_for_update().get(pk=current.webhook_id, project_id=current.project_id)
    if webhook.state != "active" or webhook.revision != current.webhook_revision:
        raise PermissionDenied
    _approval_intact(current)
    return current, webhook


def _approval_intact(current):
    if message_digest(current.message) != current.message_sha256:
        raise ValidationError("Stored message changed.")
    if current.created_at < timezone.now() - QUEUED_TTL:
        raise ValidationError("The approval expired before it could be sent.")


def _recheck_issue(delivery_id):
    """Locked current authority for a GitHub row: the grant's own actor, still a manager, on the unchanged grant."""
    delivery = SendToDelivery.objects.get(pk=delivery_id)
    Organization.objects.select_for_update().get(pk=delivery.project.organization_id)
    current = SendToDelivery.objects.select_for_update().select_related("project").get(pk=delivery_id)
    if current.state != "queued":
        raise Superseded
    require_project_action(project=current.project, user=current.actor, action=Action.MANAGE_PROJECT)
    grant = RepositoryGrant.objects.select_for_update(of=("self",)).select_related("application", "consent", "actor").get(
        pk=current.github_grant_id, project_id=current.project_id)
    if (grant.revision != current.github_grant_revision or grant.actor_id != current.actor_id
            or not grant_current(grant, purpose="issues")):
        raise PermissionDenied
    _approval_intact(current)
    return current, grant


def _recheck_tool(delivery_id):
    """Locked current authority for a Jira/Trello row: the tool's own creator, still a manager, on the unchanged tool."""
    delivery = SendToDelivery.objects.get(pk=delivery_id)
    Organization.objects.select_for_update().get(pk=delivery.project.organization_id)
    current = SendToDelivery.objects.select_for_update().select_related("project").get(pk=delivery_id)
    if current.state != "queued":
        raise Superseded
    require_project_action(project=current.project, user=current.actor, action=Action.MANAGE_PROJECT)
    tool = SendToTaskTool.objects.select_for_update().get(pk=current.task_tool_id, project_id=current.project_id)
    if (tool.state != "active" or tool.revision != current.task_tool_revision or tool.created_by_id != current.actor_id
            or tool.kind not in SENDABLE_TASK_TOOLS):
        raise PermissionDenied
    _approval_intact(current)
    return current, tool


def _finish(delivery_id, *, state, status_class="", error="", issue=None, item=None):
    with transaction.atomic():
        current = SendToDelivery.objects.select_for_update().get(pk=delivery_id)
        if state not in SendToDelivery.TRANSITIONS[current.state]:
            return current
        current.state, current.status_class, current.error_category = state, status_class, error[:48]
        if issue is not None:
            current.issue_number, current.issue_url = issue["number"], issue["url"]
        if item is not None:
            current.item_key, current.item_url = item["key"], item["url"]
        current.completed_at = timezone.now()
        current.save()
        return current


def execute_delivery(delivery_id):
    row = SendToDelivery.objects.filter(pk=delivery_id).values("webhook_id", "github_grant_id", "task_tool_id").first()
    if row is None:
        return False
    if row["github_grant_id"] is not None:
        return _execute_issue(delivery_id)
    if row["webhook_id"] is not None:
        return _execute_webhook(delivery_id)
    kind = SendToTaskTool.objects.filter(pk=row["task_tool_id"]).values_list("kind", flat=True).first()
    if kind in SENDABLE_TASK_TOOLS:
        return _execute_task_tool(delivery_id)
    # A kind without a sender is never sent; it is dropped before any request.
    _finish(delivery_id, state="failed", error="destination_unavailable")
    return False


@sensitive_variables("credentials")
def _create_item(tool, message, credentials, *, checkpoint, before_send):
    """The transport for the locked tool's own kind; both take the stored approved title/body exactly."""
    if tool.kind == SendToTaskTool.Kind.JIRA:
        return create_jira_issue(credentials=credentials, site=tool.site, project_key=tool.project_key,
                                 issue_type_id=tool.issue_type_id, message=message, checkpoint=checkpoint,
                                 before_send=before_send)
    return create_trello_card(credentials=credentials, list_id=tool.list_id, name=message["title"],
                              desc=message["body"], checkpoint=checkpoint, before_send=before_send)


@sensitive_variables("credentials")
def _execute_task_tool(delivery_id):
    try:
        with transaction.atomic():
            delivery, tool = _recheck_tool(delivery_id)
            credentials = unseal_task_tool(tool)
    except (Superseded, ObjectDoesNotExist):
        return False
    except ValidationError as error:
        expired = "expired" in " ".join(error.messages)
        _finish(delivery_id, state="failed", error="approval_expired" if expired else "message_changed")
        return False
    except PermissionDenied:
        # The authority check and an unreadable credential both raise PermissionDenied before any request.
        _finish(delivery_id, state="failed", error="authority_or_destination_changed")
        return False
    sent = {"value": False}

    def checkpoint():
        with transaction.atomic():
            _recheck_tool(delivery_id)

    def before_send():
        with transaction.atomic():
            current, _tool = _recheck_tool(delivery_id)
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    try:
        receipt = _create_item(tool, delivery.message, credentials, checkpoint=checkpoint, before_send=before_send)
    except Superseded:
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        return False
    except SendToError as failure:
        # Before the request every refusal is failed; after it only a clear provider refusal is (TASK_REFUSALS).
        refused = not (sent["value"] or failure.sent) or failure.category in TASK_REFUSALS
        _finish(delivery_id, state="failed" if refused else "unknown", status_class=failure.status_class,
                error=failure.category)
        return False
    except (PermissionDenied, ValidationError, ObjectDoesNotExist):
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        else:
            _finish(delivery_id, state="failed", error="authority_or_destination_changed")
        return False
    _finish(delivery_id, state="sent", status_class="2xx", item=receipt)
    return True


@sensitive_variables("token")
def _execute_issue(delivery_id):
    try:
        with transaction.atomic():
            delivery, grant = _recheck_issue(delivery_id)
            token = unseal_grant(f"grant:{grant.consent_id}", grant.encrypted_tokens)["access_token"]
    except (Superseded, ObjectDoesNotExist):
        return False
    except ValidationError as error:
        expired = "expired" in " ".join(error.messages)
        _finish(delivery_id, state="failed", error="approval_expired" if expired else "message_changed")
        return False
    except PermissionDenied:
        _finish(delivery_id, state="failed", error="authority_or_destination_changed")
        return False
    except (RepositoryError, KeyError, TypeError):
        _finish(delivery_id, state="failed", error="credential_unavailable")
        return False
    sent = {"value": False}

    def checkpoint():
        with transaction.atomic():
            _recheck_issue(delivery_id)

    def before_send():
        with transaction.atomic():
            current, _grant = _recheck_issue(delivery_id)
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    payload = {"title": delivery.message["title"], "body": delivery.message["body"]}
    try:
        created = github_request(f"/repos/{grant.repository}/issues", token=token, checkpoint=checkpoint,
                                 before_send=before_send, write={"operation": "create_issue", "payload": payload})
        receipt = issue_receipt(created, repository=grant.repository, repository_id=grant.repository_id)
    except Superseded:
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        return False
    except RepositoryError as failure:
        refused = not sent["value"] or failure.category in ISSUE_REFUSALS
        _finish(delivery_id, state="failed" if refused else "unknown", error=failure.category)
        return False
    except (PermissionDenied, ValidationError, ObjectDoesNotExist):
        if sent["value"]:
            _finish(delivery_id, state="unknown", error="request_outcome_unknown")
        else:
            _finish(delivery_id, state="failed", error="authority_or_destination_changed")
        return False
    _finish(delivery_id, state="sent", status_class="2xx", issue=receipt)
    return True


@sensitive_variables("secret")
def _execute_webhook(delivery_id):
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


class SendAuthority:
    """What one person may send to right now, per destination, from the database only (no network call).

    A webhook needs a manager and an active endpoint. A GitHub issue is written as the grant's own GitHub user, so
    only that person, while a manager, on a current issues grant (unexpired token, unchanged App) can send with it.
    Each grant is checked once per request.
    """

    def __init__(self, project, user):
        self.user = user
        try:
            require_project_action(project=project, user=user, action=Action.MANAGE_PROJECT)
            self.can_manage = True
        except PermissionDenied:
            self.can_manage = False
        self._current = {}

    def grant_current(self, grant):
        if grant.pk not in self._current:
            self._current[grant.pk] = grant_current(grant, purpose="issues")
        return self._current[grant.pk]

    def can_send_with(self, grant):
        return self.can_manage and grant.actor_id == self.user.pk and self.grant_current(grant)

    def can_send_with_tool(self, tool):
        """A card or issue is created with the tool creator's own token, so only they (while a manager) send with it."""
        return (self.can_manage and tool.created_by_id == self.user.pk and tool.state == "active"
                and tool.kind in SENDABLE_TASK_TOOLS)

    def can_send(self, delivery):
        if delivery.github_grant_id is not None:
            return self.can_send_with(delivery.github_grant)
        if delivery.webhook_id is not None:
            return self.can_manage and delivery.webhook.state == "active"
        return self.can_send_with_tool(delivery.task_tool)


ISSUE_GRANT_LIMIT = 20


def issue_grants(project, authority):
    """This project's active issues grants, newest first and bounded; an expired token shows as not current."""
    rows = list(RepositoryGrant.objects.filter(project=project, application__key="issues", state="active")
                .select_related("application", "consent", "actor").order_by("-pk")[:ISSUE_GRANT_LIMIT + 1])
    return [{"id": row.pk, "repository": row.repository, "repository_id": row.repository_id,
             "expires_at": row.expires_at.isoformat(), "source_current": authority.grant_current(row),
             "connected_by_you": row.actor_id == authority.user.pk, "can_send": authority.can_send_with(row)}
            for row in rows[:ISSUE_GRANT_LIMIT]], len(rows) > ISSUE_GRANT_LIMIT


TASK_TOOL_LIMIT = 50


def task_tool_payload(row, authority):
    """C11.2d: the target and who may send with it; the credentials (and the creator's email) never leave the row."""
    return {"id": row.pk, "kind": row.kind, "name": row.name, "host": row.host, "project_key": row.project_key,
            "issue_type_id": row.issue_type_id, "list_id": row.list_id, "state": row.state, "revision": row.revision,
            "created_at": row.created_at.isoformat(),
            "disabled_at": row.disabled_at.isoformat() if row.disabled_at else None,
            "connected_by_you": row.created_by_id == authority.user.pk,
            "can_send": authority.can_send_with_tool(row)}


def task_tools(project, authority):
    """This project's Jira/Trello destinations, active first, newest first and bounded."""
    rows = list(SendToTaskTool.objects.filter(project=project).order_by("state", "-pk")[:TASK_TOOL_LIMIT + 1])
    return [task_tool_payload(row, authority) for row in rows[:TASK_TOOL_LIMIT]], len(rows) > TASK_TOOL_LIMIT


def delivery_payload(row, authority):
    """`can_resend` is for the person asking (`authority`): a re-send is a new send by them. Every row has the same
    keys; the destination's own ones are null on the other kinds."""
    none = {"webhook_id": None, "webhook_name": None, "github_grant_id": None, "repository": None,
            "task_tool_id": None, "task_tool_name": None, "item_key": None, "item_url": None}
    if row.github_grant_id is not None:
        destination = {**none, "destination_type": "github_issue", "host": "github.com",
                       "github_grant_id": row.github_grant_id, "repository": row.github_grant.repository}
    elif row.task_tool_id is not None:
        destination = {**none, "destination_type": f"{row.task_tool.kind}_task", "host": row.task_tool.host,
                       "task_tool_id": row.task_tool_id, "task_tool_name": row.task_tool.name,
                       "item_key": row.item_key or None, "item_url": row.item_url or None}
    else:
        destination = {**none, "destination_type": "webhook", "webhook_id": row.webhook_id,
                       "webhook_name": row.webhook.name, "host": row.webhook.host}
    return {"id": row.pk, **destination,
            "source_type": row.source_type, "source_id": row.source_id, "title": row.message.get("title", ""),
            "message_sha256": row.message_sha256, "attempt": row.attempt, "retry_of": row.retry_of,
            "state": row.state, "status_class": row.status_class, "error_category": row.error_category,
            "issue_number": row.issue_number, "issue_url": row.issue_url or None,
            "created_at": row.created_at.isoformat(), "sent_at": row.sent_at.isoformat() if row.sent_at else None,
            "completed_at": row.completed_at.isoformat() if row.completed_at else None,
            "can_resend": row.state in SendToDelivery.RESENDABLE and authority.can_send(row)
                          and not SendToDelivery.objects.filter(retry_of=row.pk).exists()}
