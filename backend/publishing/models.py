"""P14-01: project-bound WordPress connections and approval-bound publication attempts.

A connection stores one least-privilege WordPress application password for one verified
project origin. A publication sends one exact human-approved content revision once; an
uncertain write is never repeated until it is reconciled against the site.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone


class WordPressConnection(models.Model):
    class State(models.TextChoices):
        ACTIVE = "active", "Active"
        DISCONNECTED = "disconnected", "Disconnected"

    class Mode(models.TextChoices):
        DRAFT = "draft", "Create WordPress drafts only"
        PUBLISH = "publish", "Drafts or explicitly confirmed live posts"

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="wordpress_connections")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="wordpress_connections")
    site_url = models.URLField(max_length=512)
    username = models.CharField(max_length=60)
    encrypted_credentials = models.TextField(blank=True)
    wordpress_user_id = models.PositiveBigIntegerField(null=True, blank=True)
    application_password_uuid = models.CharField(max_length=36, blank=True)
    roles = models.JSONField(default=list)
    can_publish = models.BooleanField(default=False)
    mode = models.CharField(max_length=8, choices=Mode.choices, default=Mode.DRAFT)
    state = models.CharField(max_length=16, choices=State.choices, default=State.ACTIVE)
    revision = models.PositiveIntegerField(default=1)
    verified_at = models.DateTimeField()
    disconnected_at = models.DateTimeField(null=True, blank=True)
    disconnect_evidence = models.CharField(max_length=48, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project"], condition=Q(state="active"),
                                    name="publishing_one_active_wordpress_connection"),
            models.CheckConstraint(condition=Q(state="active", encrypted_credentials__startswith="v1:", disconnected_at__isnull=True)
                                   | Q(state="disconnected", encrypted_credentials="", disconnected_at__isnull=False),
                                   name="publishing_wordpress_connection_state"),
            models.CheckConstraint(condition=Q(mode__in=["draft", "publish"]), name="publishing_wordpress_mode_valid"),
            models.CheckConstraint(condition=~Q(mode="publish") | Q(can_publish=True), name="publishing_wordpress_publish_capability"),
        ]

    def clean(self):
        from .wordpress import normalize_site_url
        self.site_url = normalize_site_url(self.site_url)
        if self.project.organization_id != self.organization_id or not timezone.is_aware(self.verified_at):
            raise ValidationError("A WordPress connection must stay within its project and organization.")
        if self.state == self.State.ACTIVE and (not self.wordpress_user_id or type(self.roles) is not list):
            raise ValidationError("An active connection needs a verified WordPress user.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.DISCONNECTED or self.revision != previous.revision + 1
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "actor_id", "site_url", "username", "wordpress_user_id", "created_at"))):
                raise ValidationError("Connection identity is immutable; connect again for another site or user.")
        self.full_clean()
        return super().save(*args, **kwargs)


class WordPressPublication(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued", "Queued; nothing sent"
        SENDING = "sending", "Request sent; awaiting response"
        SUCCEEDED = "succeeded", "WordPress confirmed the post"
        OUTCOME_UNKNOWN = "outcome_unknown", "Outcome unknown; reconcile before another attempt"
        FAILED = "failed", "Not sent or rejected; no post created"
        RECONCILED_FOUND = "reconciled_found", "Reconciled: post found on the site"
        RECONCILED_ABSENT = "reconciled_absent", "Reconciled: no post found"

    class Status(models.TextChoices):
        DRAFT = "draft", "WordPress draft"
        PUBLISH = "publish", "Live WordPress post"

    UNRESOLVED = ("queued", "sending", "outcome_unknown")

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="wordpress_publications")
    connection = models.ForeignKey(WordPressConnection, on_delete=models.PROTECT, related_name="publications")
    connection_revision = models.PositiveIntegerField()
    content_revision = models.ForeignKey("jobs.ContentRevision", on_delete=models.PROTECT, related_name="wordpress_publications")
    content_sha256 = models.CharField(max_length=64, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="wordpress_publications")
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    marker = models.CharField(max_length=40, unique=True, validators=[RegexValidator(r"^seoops-[0-9a-f]{32}$")])
    target_status = models.CharField(max_length=8, choices=Status.choices)
    # Update rewrites the post an earlier confirmed publication of this content item created on the same site.
    operation = models.CharField(max_length=8, choices=[("create", "Create post"), ("update", "Update earlier post")], default="create")
    target_post_id = models.PositiveBigIntegerField(null=True, blank=True)
    state = models.CharField(max_length=20, choices=State.choices, default=State.QUEUED)
    error_category = models.CharField(max_length=48, blank=True)
    provider_post_id = models.PositiveBigIntegerField(null=True, blank=True)
    provider_status = models.CharField(max_length=16, blank=True)
    provider_link = models.URLField(max_length=1024, blank=True)
    provider_modified_at = models.CharField(max_length=32, blank=True)
    dispatched_at = models.DateTimeField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    reconciled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                      related_name="wordpress_reconciliations")
    reconciled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="publishing_unique_wordpress_request"),
            # At most one unresolved write per content item revision: no silent duplicate posts.
            models.UniqueConstraint(fields=["content_revision"], condition=Q(state__in=["queued", "sending", "outcome_unknown"]),
                                    name="publishing_one_unresolved_wordpress_attempt"),
            models.CheckConstraint(condition=Q(target_status__in=["draft", "publish"]), name="publishing_wordpress_target_valid"),
            models.CheckConstraint(condition=Q(operation="create", target_post_id__isnull=True)
                                   | Q(operation="update", target_post_id__isnull=False), name="publishing_wordpress_operation_valid"),
            models.CheckConstraint(condition=~Q(state__in=["succeeded", "reconciled_found"]) | Q(provider_post_id__isnull=False),
                                   name="publishing_wordpress_receipt_complete"),
            models.CheckConstraint(condition=~Q(state__in=["sending", "succeeded", "outcome_unknown", "reconciled_found", "reconciled_absent"])
                                   | Q(sent_at__isnull=False), name="publishing_wordpress_sent_recorded"),
        ]
        ordering = ["-pk"]

    TRANSITIONS = {
        "queued": {"sending", "failed"},
        "sending": {"succeeded", "outcome_unknown", "failed"},
        "outcome_unknown": {"reconciled_found", "reconciled_absent"},
        "succeeded": set(),
        "failed": set(),
        "reconciled_found": set(),
        "reconciled_absent": set(),
    }

    def clean(self):
        revision = self.content_revision
        if (self.project.organization_id != self.organization_id or self.connection.project_id != self.project_id
            or revision.project_id != self.project_id):
            raise ValidationError("Publication, connection and content must belong to one project.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "connection_id", "connection_revision", "content_revision_id",
                    "content_sha256", "actor_id", "request_key", "marker", "target_status", "operation", "target_post_id", "created_at"))):
                raise ValidationError("Publication identity is immutable and its outcome only moves forward.")
        elif self.state != self.State.QUEUED:
            raise ValidationError("Publications start queued.")
        self.full_clean()
        return super().save(*args, **kwargs)


from .meta_models import MetaApplication, MetaConnection, MetaIntent, SocialInsightSnapshot, SocialSchedule  # noqa: E402,F401
from .site_api_models import SiteApiAssignment, SiteApiConnector, SiteApiPublication  # noqa: E402,F401
