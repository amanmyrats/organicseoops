"""C11.1b: project webhook endpoints and the log of explicit, approved sends to them.

A webhook holds one HTTPS address and one encrypted signing secret. The address itself can carry a token (Slack and
Discord style), so it stays on the endpoint row only and never on deliveries, logs or the delivery log payload.
A delivery is one person's approval of one exact message for one endpoint: its bytes are stored at approval and sent
at most once. An uncertain outcome is never retried by the platform; a person can re-send it as a new attempt.
C11.1c2: a delivery's destination is either a webhook or an issues-purpose GitHub repository grant, never both.
C11.2: or a Jira/Trello task tool; still exactly one destination per row.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

_SHA256 = RegexValidator(r"^[0-9a-f]{64}$")


class SendToWebhook(models.Model):
    class State(models.TextChoices):
        ACTIVE = "active", "Active"
        DISABLED = "disabled", "Disabled"

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="send_to_webhooks")
    name = models.CharField(max_length=80)
    url = models.CharField(max_length=512)
    encrypted_secret = models.TextField(max_length=4096)
    state = models.CharField(max_length=16, choices=State.choices, default=State.ACTIVE)
    revision = models.PositiveIntegerField(default=1)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="send_to_webhooks")
    disabled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                    related_name="disabled_send_to_webhooks")
    disabled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state="active", disabled_at__isnull=True, encrypted_secret__startswith="v1:")
                                   | Q(state="disabled", disabled_at__isnull=False),
                                   name="jobs_send_to_webhook_state_valid"),
        ]
        ordering = ["-pk"]

    def clean(self):
        from .send_to import clean_text, normalize_webhook_url
        self.url = normalize_webhook_url(self.url)
        if not self.name or clean_text(self.name, 80) != self.name:
            raise ValidationError("Name the endpoint in plain text of at most 80 characters.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.DISABLED
                    or any(getattr(self, field) != getattr(previous, field)
                           for field in ("project_id", "url", "encrypted_secret", "created_by_id", "created_at"))):
                raise ValidationError("An endpoint is only ever disabled; add a new one for another address.")
        elif self.state != self.State.ACTIVE:
            raise ValidationError("Endpoints start active.")
        self.full_clean()
        return super().save(*args, **kwargs)

    @property
    def host(self):
        return self.url.split("/")[2]


class SendToTaskTool(models.Model):
    """C11.2: a Jira Cloud project or a Trello list a manager connected with their own sealed credentials.

    The issue or card is written as the person whose token it is, so only `created_by` may send with it. The target
    fields and credentials never change: a tool is only ever disabled, and another one is added for another target.
    """

    class Kind(models.TextChoices):
        JIRA = "jira", "Jira Cloud"
        TRELLO = "trello", "Trello"

    class State(models.TextChoices):
        ACTIVE = "active", "Active"
        DISABLED = "disabled", "Disabled"

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="send_to_task_tools")
    kind = models.CharField(max_length=16, choices=Kind.choices)
    name = models.CharField(max_length=80)
    site = models.CharField(max_length=100, blank=True)  # Jira: `<name>.atlassian.net`
    project_key = models.CharField(max_length=32, blank=True)  # Jira
    issue_type_id = models.CharField(max_length=20, blank=True)  # Jira
    list_id = models.CharField(max_length=64, blank=True)  # Trello
    encrypted_credentials = models.TextField(max_length=4096)
    state = models.CharField(max_length=16, choices=State.choices, default=State.ACTIVE)
    revision = models.PositiveIntegerField(default=1)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="send_to_task_tools")
    disabled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                    related_name="disabled_send_to_task_tools")
    disabled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(state="active", disabled_at__isnull=True, encrypted_credentials__startswith="v1:")
                | Q(state="disabled", disabled_at__isnull=False),
                name="jobs_send_to_task_tool_state_valid"),
            models.CheckConstraint(
                condition=(Q(kind="jira", list_id="") & ~Q(site="") & ~Q(project_key="") & ~Q(issue_type_id=""))
                | (Q(kind="trello", site="", project_key="", issue_type_id="") & ~Q(list_id="")),
                name="jobs_send_to_task_tool_target_valid"),
        ]
        ordering = ["-pk"]

    def clean(self):
        from .send_to import clean_text, task_tool_target
        if not self.name or clean_text(self.name, 80) != self.name:
            raise ValidationError("Name the destination in plain text of at most 80 characters.")
        target = task_tool_target(self.kind, site=self.site, project_key=self.project_key,
                                  issue_type_id=self.issue_type_id, list_id=self.list_id)
        if target != {"site": self.site, "project_key": self.project_key, "issue_type_id": self.issue_type_id,
                      "list_id": self.list_id}:
            raise ValidationError("Store the destination in its checked form.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.DISABLED
                    or any(getattr(self, field) != getattr(previous, field)
                           for field in ("project_id", "kind", "site", "project_key", "issue_type_id", "list_id",
                                         "encrypted_credentials", "created_by_id", "created_at"))):
                raise ValidationError("A destination is only ever disabled; add a new one for another target.")
        elif self.state != self.State.ACTIVE:
            raise ValidationError("Destinations start active.")
        self.full_clean()
        return super().save(*args, **kwargs)

    @property
    def host(self):
        return self.site if self.kind == self.Kind.JIRA else "trello.com"


class SendToDelivery(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued", "Approved; nothing sent yet"
        SENDING = "sending", "Request sent; awaiting response"
        SENT = "sent", "The endpoint accepted the message"
        FAILED = "failed", "Not sent or refused by the endpoint"
        UNKNOWN = "unknown", "Outcome unknown; never re-sent automatically"

    TRANSITIONS = {"queued": {"sending", "failed"}, "sending": {"sent", "failed", "unknown"},
                   "sent": set(), "failed": set(), "unknown": set()}
    RESENDABLE = ("failed", "unknown")

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="send_to_deliveries")
    # Exactly one destination per row: a webhook endpoint or (C11.1c2) an issues-purpose GitHub repository grant.
    webhook = models.ForeignKey(SendToWebhook, null=True, blank=True, on_delete=models.PROTECT, related_name="deliveries")
    webhook_revision = models.PositiveIntegerField(null=True, blank=True)
    github_grant = models.ForeignKey("integrations.RepositoryGrant", null=True, blank=True, on_delete=models.PROTECT,
                                     related_name="send_to_deliveries")
    github_grant_revision = models.PositiveIntegerField(null=True, blank=True)
    # The created issue, recorded only from a receipt bound to the granted repository.
    issue_number = models.PositiveBigIntegerField(null=True, blank=True)
    issue_url = models.CharField(max_length=300, blank=True)
    # C11.2: a Jira issue or a Trello card, through a task tool; its key/link only from a receipt bound to that tool.
    task_tool = models.ForeignKey(SendToTaskTool, null=True, blank=True, on_delete=models.PROTECT,
                                  related_name="deliveries")
    task_tool_revision = models.PositiveIntegerField(null=True, blank=True)
    item_key = models.CharField(max_length=64, blank=True)
    item_url = models.CharField(max_length=300, blank=True)
    destination = models.CharField(max_length=64)
    attempt = models.PositiveSmallIntegerField(default=1)
    # The re-sent delivery's id in this project; a plain id so organization deletion has no self-protected rows.
    retry_of = models.PositiveBigIntegerField(null=True, blank=True, unique=True)
    delivery_key = models.CharField(max_length=64, unique=True, validators=[_SHA256])
    source_type = models.CharField(max_length=16, choices=[("finding", "Finding"), ("action", "Action")])
    source_id = models.PositiveBigIntegerField()
    message = models.JSONField()
    message_sha256 = models.CharField(max_length=64, validators=[_SHA256])
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="send_to_deliveries")
    state = models.CharField(max_length=16, choices=State.choices, default=State.QUEUED)
    status_class = models.CharField(max_length=3, blank=True, choices=[(v, v) for v in ("2xx", "3xx", "4xx", "5xx")])
    error_category = models.CharField(max_length=48, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["queued", "sending", "sent", "failed", "unknown"]),
                                   name="jobs_send_to_delivery_state_valid"),
            models.CheckConstraint(condition=~Q(state__in=["sending", "sent", "unknown"]) | Q(sent_at__isnull=False),
                                   name="jobs_send_to_delivery_sent_recorded"),
            models.CheckConstraint(condition=~Q(state="sent") | Q(status_class="2xx"),
                                   name="jobs_send_to_delivery_sent_is_2xx"),
            models.CheckConstraint(condition=Q(attempt=1, retry_of__isnull=True) | Q(attempt__gt=1, retry_of__isnull=False),
                                   name="jobs_send_to_delivery_attempt_chain"),
            models.CheckConstraint(
                condition=Q(webhook__isnull=False, webhook_revision__isnull=False, github_grant__isnull=True,
                            github_grant_revision__isnull=True, task_tool__isnull=True, task_tool_revision__isnull=True)
                | Q(webhook__isnull=True, webhook_revision__isnull=True, github_grant__isnull=False,
                    github_grant_revision__isnull=False, task_tool__isnull=True, task_tool_revision__isnull=True)
                | Q(webhook__isnull=True, webhook_revision__isnull=True, github_grant__isnull=True,
                    github_grant_revision__isnull=True, task_tool__isnull=False, task_tool_revision__isnull=False),
                name="jobs_send_to_delivery_one_destination"),
            models.CheckConstraint(
                condition=Q(issue_number__isnull=True, issue_url="")
                | Q(github_grant__isnull=False, state="sent", issue_number__isnull=False, issue_url__startswith="https://github.com/"),
                name="jobs_send_to_delivery_issue_receipt"),
            models.CheckConstraint(
                condition=Q(item_key="", item_url="")
                | (Q(task_tool__isnull=False, state="sent", item_url__startswith="https://") & ~Q(item_key="")),
                name="jobs_send_to_delivery_item_receipt"),
        ]
        ordering = ["-pk"]

    def clean(self):
        destinations = [row for row in (self.webhook if self.webhook_id else None,
                                        self.github_grant if self.github_grant_id else None,
                                        self.task_tool if self.task_tool_id else None) if row is not None]
        if (len(destinations) != 1 or destinations[0].project_id != self.project_id
                or self.message.get("source", {}).get("project_id") != self.project_id):
            raise ValidationError("A delivery, its destination and its message belong to one project.")
        if self.github_grant_id and self.github_grant.application.key != "issues":
            raise ValidationError("Issues are only opened through a repository connected for issues.")
        if self.retry_of is not None and self._state.adding and not type(self).objects.filter(
                pk=self.retry_of, project_id=self.project_id, webhook_id=self.webhook_id,
                github_grant_id=self.github_grant_id, task_tool_id=self.task_tool_id,
                message_sha256=self.message_sha256, state__in=self.RESENDABLE,
                attempt=self.attempt - 1).exists():
            raise ValidationError("A re-send repeats a failed or unknown message to the same destination.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                    or any(getattr(self, field) != getattr(previous, field) for field in (
                        "project_id", "webhook_id", "webhook_revision", "github_grant_id", "github_grant_revision",
                        "task_tool_id", "task_tool_revision", "destination", "attempt", "retry_of",
                        "delivery_key", "source_type", "source_id", "message", "message_sha256", "actor_id", "created_at"))):
                raise ValidationError("Delivery identity is immutable and its outcome only moves forward.")
        elif self.state != self.State.QUEUED:
            raise ValidationError("Deliveries start queued.")
        self.full_clean()
        return super().save(*args, **kwargs)
