"""P14-02: Meta (Facebook Page, linked Instagram account) consent, native schedules and first-party insights.

Only Facebook Page text posts are scheduled, using Meta's own ``scheduled_publish_time``; Instagram publishing
needs media and stays unavailable. Instagram is used for first-party account insights only.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

DIGEST = RegexValidator(r"^[0-9a-f]{64}$")
NUMERIC_ID = RegexValidator(r"^[0-9]{1,32}$")


class MetaApplication(models.Model):
    key = models.CharField(max_length=8, unique=True, default="primary", editable=False)
    app_id = models.CharField(max_length=32, validators=[NUMERIC_ID])
    redirect_uri = models.URLField(max_length=512)
    # Graph API version used for every request; the default is a draft pending live confirmation.
    graph_version = models.CharField(max_length=8, default="v21.0", validators=[RegexValidator(r"^v[1-9][0-9]?\.0$")])
    encrypted_secret = models.TextField(max_length=8192, editable=False)
    revision = models.PositiveIntegerField(default=1)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(key="primary", encrypted_secret__startswith="v1:"),
            name="publishing_meta_app_valid")]

    def clean(self):
        from .meta import callback_uri
        callback_uri(self.redirect_uri)
        if self.key != "primary" or not self.encrypted_secret.startswith("v1:"):
            raise ValidationError("Meta application credentials must be encrypted.")

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)


class MetaIntent(models.Model):
    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="meta_intents")
    application = models.ForeignKey(MetaApplication, on_delete=models.PROTECT)
    app_revision = models.PositiveIntegerField()
    state_digest = models.CharField(max_length=64, unique=True, validators=[DIGEST])
    session_digest = models.CharField(max_length=64, validators=[DIGEST])
    status = models.CharField(max_length=12, default="pending", choices=[("pending", "Pending"), ("consumed", "Consumed"), ("denied", "Denied")])
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(status="pending", used_at__isnull=True)
            | Q(status__in=["consumed", "denied"], used_at__isnull=False), name="publishing_meta_intent_valid")]

    def clean(self):
        if self.project_id and self.organization_id != self.project.organization_id:
            raise ValidationError("Meta consent must stay within one organization and project.")


class MetaConnection(models.Model):
    class State(models.TextChoices):
        SELECTING = "selecting", "Choose one Facebook Page"
        ACTIVE = "active", "Active"
        DISCONNECTED = "disconnected", "Disconnected"

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="meta_connections")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="meta_connections")
    intent = models.OneToOneField(MetaIntent, on_delete=models.PROTECT)
    application = models.ForeignKey(MetaApplication, on_delete=models.PROTECT)
    # Page names/ids offered by Meta while selecting; never tokens.
    candidates = models.JSONField(default=list, blank=True)
    page_id = models.CharField(max_length=32, blank=True, validators=[NUMERIC_ID])
    page_name = models.CharField(max_length=200, blank=True)
    page_tasks = models.JSONField(default=list, blank=True)
    instagram_user_id = models.CharField(max_length=32, blank=True, validators=[NUMERIC_ID])
    instagram_username = models.CharField(max_length=60, blank=True)
    granted_scopes = models.JSONField(default=list, blank=True)
    encrypted_credentials = models.TextField(max_length=16384, blank=True)
    state = models.CharField(max_length=12, choices=State.choices, default=State.SELECTING)
    revision = models.PositiveIntegerField(default=1)
    verified_at = models.DateTimeField(null=True, blank=True)
    disconnected_at = models.DateTimeField(null=True, blank=True)
    disconnect_evidence = models.CharField(max_length=48, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project"], condition=Q(state__in=["selecting", "active"]),
                                    name="publishing_one_live_meta_connection"),
            models.CheckConstraint(condition=Q(state__in=["selecting", "active"], encrypted_credentials__startswith="v1:", disconnected_at__isnull=True)
                | Q(state="disconnected", encrypted_credentials="", disconnected_at__isnull=False), name="publishing_meta_connection_state"),
            models.CheckConstraint(condition=~Q(state="active") | (~Q(page_id="") & Q(verified_at__isnull=False)),
                name="publishing_meta_active_page"),
        ]

    def clean(self):
        if self.project.organization_id != self.organization_id or self.intent.project_id != self.project_id:
            raise ValidationError("A Meta connection must stay within its consented project.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.DISCONNECTED or self.revision != previous.revision + 1
                or previous.state == self.State.ACTIVE and self.page_id != previous.page_id
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "actor_id", "intent_id", "application_id", "created_at"))):
                raise ValidationError("Connection identity is immutable; connect again for another Page.")
        self.full_clean()
        return super().save(*args, **kwargs)


class SocialSchedule(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued", "Queued; nothing sent"
        SENDING = "sending", "Request sent; awaiting response"
        SCHEDULED = "scheduled", "Scheduled natively by Meta"
        PUBLISHED = "published", "Published by Meta"
        CANCELLED = "cancelled", "Cancelled before publication"
        OUTCOME_UNKNOWN = "outcome_unknown", "Outcome unknown; reconcile before another attempt"
        FAILED = "failed", "Not sent or rejected; nothing scheduled"
        RECONCILED_ABSENT = "reconciled_absent", "Reconciled: nothing found on the Page"

    UNRESOLVED = ("queued", "sending", "outcome_unknown")
    TRANSITIONS = {
        "queued": {"sending", "failed", "cancelled"},
        "sending": {"scheduled", "outcome_unknown", "failed"},
        "outcome_unknown": {"scheduled", "published", "reconciled_absent"},
        "scheduled": {"published", "cancelled"},
        "published": set(), "cancelled": set(), "failed": set(), "reconciled_absent": set(),
    }

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="social_schedules")
    connection = models.ForeignKey(MetaConnection, on_delete=models.PROTECT, related_name="schedules")
    connection_revision = models.PositiveIntegerField()
    content_revision = models.ForeignKey("jobs.ContentRevision", on_delete=models.PROTECT, related_name="social_schedules")
    content_sha256 = models.CharField(max_length=64, validators=[DIGEST])
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="social_schedules")
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    platform = models.CharField(max_length=16, choices=[("facebook_page", "Facebook Page")], default="facebook_page")
    scheduled_for = models.DateTimeField()
    timezone_name = models.CharField(max_length=64)
    state = models.CharField(max_length=20, choices=State.choices, default=State.QUEUED)
    error_category = models.CharField(max_length=48, blank=True)
    provider_post_id = models.CharField(max_length=80, blank=True, validators=[RegexValidator(r"^([0-9]{1,32}_)?[0-9]{1,32}$")])
    provider_permalink = models.URLField(max_length=1024, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    cancelled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                     related_name="social_cancellations")
    reconciled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                      related_name="social_reconciliations")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-pk"]
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="publishing_unique_social_request"),
            models.UniqueConstraint(fields=["content_revision"], condition=Q(state__in=["queued", "sending", "outcome_unknown", "scheduled"]),
                                    name="publishing_one_open_social_schedule"),
            models.CheckConstraint(condition=~Q(state__in=["scheduled", "published"]) | ~Q(provider_post_id=""),
                                   name="publishing_social_receipt_complete"),
            models.CheckConstraint(condition=~Q(state__in=["sending", "scheduled", "published", "outcome_unknown", "reconciled_absent"])
                                   | Q(sent_at__isnull=False), name="publishing_social_sent_recorded"),
        ]

    def clean(self):
        if (self.project.organization_id != self.organization_id or self.connection.project_id != self.project_id
            or self.content_revision.project_id != self.project_id or not timezone.is_aware(self.scheduled_for)):
            raise ValidationError("Schedule, connection and content must belong to one project.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "connection_id", "connection_revision", "content_revision_id",
                    "content_sha256", "actor_id", "request_key", "platform", "scheduled_for", "created_at"))):
                raise ValidationError("Schedule identity is immutable and its outcome only moves forward.")
        elif self.state != self.State.QUEUED:
            raise ValidationError("Schedules start queued.")
        self.full_clean()
        return super().save(*args, **kwargs)


class SocialInsightSnapshot(models.Model):
    """Immutable first-party metrics exactly as Meta returned them for an authorized Page or account."""
    class Source(models.TextChoices):
        PAGE = "facebook_page", "Facebook Page"
        POST = "facebook_post", "Facebook Page post"
        INSTAGRAM = "instagram_account", "Instagram professional account"

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="social_insights")
    connection = models.ForeignKey(MetaConnection, on_delete=models.PROTECT, related_name="insights")
    schedule = models.ForeignKey(SocialSchedule, null=True, blank=True, on_delete=models.PROTECT, related_name="insights")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="social_insights")
    source = models.CharField(max_length=20, choices=Source.choices)
    object_id = models.CharField(max_length=80)
    date_start = models.DateField(null=True, blank=True)
    date_end = models.DateField(null=True, blank=True)
    metrics = models.JSONField(default=dict, blank=True)
    unavailable = models.JSONField(default=list, blank=True)
    collected_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-pk"]
        constraints = [models.CheckConstraint(condition=Q(source="facebook_post", schedule__isnull=False)
            | Q(source__in=["facebook_page", "instagram_account"], schedule__isnull=True, date_start__isnull=False, date_end__isnull=False),
            name="publishing_social_insight_scope")]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Insight snapshots are immutable.")
        if self.project.organization_id != self.organization_id or self.connection.project_id != self.project_id:
            raise ValidationError("Insights must stay within one project.")
        return super().save(*args, **kwargs)
