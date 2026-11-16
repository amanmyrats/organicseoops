"""D463: staff-configured website API connectors assigned to organizations, and approval-bound draft attempts.

A connector holds one least-privilege editorial login for one customer website's own authoring API. Staff
create and verify it, then assign it to the organizations allowed to use it. A project uses an assigned
connector only for a site origin whose ownership the project verified. A publication sends one exact
human-approved revision once, as a site draft; an uncertain write is never repeated until reconciled.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q


class SiteApiConnector(models.Model):
    class Kind(models.TextChoices):
        BLOG_AUTHORING_V2 = "blog_authoring_v2", "Blog authoring API, contract version 2 (drafts only)"

    class State(models.TextChoices):
        ACTIVE = "active", "Active"
        DISABLED = "disabled", "Disabled"

    name = models.CharField(max_length=120)
    kind = models.CharField(max_length=32, choices=Kind.choices, default=Kind.BLOG_AUTHORING_V2)
    api_base_url = models.URLField(max_length=512, help_text="HTTPS API base, for example https://backend.example.com/api/v1")
    site_url = models.URLField(max_length=512, help_text="Public website origin, for example https://example.com")
    login_email = models.EmailField(max_length=254)
    encrypted_credentials = models.TextField(blank=True)
    default_author = models.CharField(max_length=120, blank=True)
    state = models.CharField(max_length=16, choices=State.choices, default=State.ACTIVE)
    revision = models.PositiveIntegerField(default=1)
    # Verification applies to one exact revision; any address or credential change needs a new check.
    verified_revision = models.PositiveIntegerField(null=True, blank=True)
    verified_at = models.DateTimeField(null=True, blank=True)
    languages = models.JSONField(default=list, blank=True)
    remote_role = models.CharField(max_length=40, blank=True)
    verification_error = models.CharField(max_length=48, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["active", "disabled"]), name="publishing_site_api_state_valid"),
            models.CheckConstraint(condition=Q(verified_revision__isnull=True) | Q(verified_at__isnull=False),
                                   name="publishing_site_api_verified_time"),
        ]
        ordering = ["name", "pk"]

    def __str__(self):
        return f"{self.name} ({self.site_url})"

    @property
    def usable(self):
        return (self.state == self.State.ACTIVE and self.verified_revision == self.revision
                and self.encrypted_credentials.startswith("v1:"))

    def clean(self):
        from .site_api import normalize_api_base, normalize_site_origin
        self.api_base_url = normalize_api_base(self.api_base_url)
        self.site_url = normalize_site_origin(self.site_url)
        if type(self.languages) is not list or len(self.languages) > 8 or any(
                type(code) is not str or len(code) != 2 for code in self.languages):
            raise ValidationError("Connector languages come from the site's discovery response.")


class SiteApiAssignment(models.Model):
    connector = models.ForeignKey(SiteApiConnector, on_delete=models.PROTECT, related_name="assignments")
    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT, related_name="site_api_assignments")
    note = models.CharField(max_length=200, blank=True)
    assigned_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                    related_name="site_api_assignments")
    assigned_at = models.DateTimeField(auto_now_add=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoked_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL,
                                   related_name="site_api_revocations")
    revoke_reason = models.CharField(max_length=48, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["connector", "organization"], condition=Q(revoked_at__isnull=True),
                                    name="publishing_one_active_site_api_assignment"),
        ]
        ordering = ["-pk"]

    def __str__(self):
        return f"{self.connector.name} → organization {self.organization_id}"

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.revoked_at is not None or any(getattr(self, field) != getattr(previous, field)
                    for field in ("connector_id", "organization_id", "assigned_at"))):
                raise ValidationError("An assignment is only ever revoked; assign again for another organization.")
        self.full_clean()
        return super().save(*args, **kwargs)


class SiteApiPublication(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued", "Queued; nothing sent"
        SENDING = "sending", "Request sent; awaiting response"
        SUCCEEDED = "succeeded", "The site confirmed the draft"
        OUTCOME_UNKNOWN = "outcome_unknown", "Outcome unknown; reconcile before another attempt"
        FAILED = "failed", "Not sent or rejected; no draft created"
        RECONCILED_FOUND = "reconciled_found", "Reconciled: draft found on the site"
        RECONCILED_ABSENT = "reconciled_absent", "Reconciled: no draft found"

    UNRESOLVED = ("queued", "sending", "outcome_unknown")

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="site_api_publications")
    connector = models.ForeignKey(SiteApiConnector, on_delete=models.PROTECT, related_name="publications")
    connector_revision = models.PositiveIntegerField()
    assignment = models.ForeignKey(SiteApiAssignment, on_delete=models.PROTECT, related_name="publications")
    content_revision = models.ForeignKey("jobs.ContentRevision", on_delete=models.PROTECT, related_name="site_api_publications")
    content_sha256 = models.CharField(max_length=64, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    document = models.JSONField()
    document_sha256 = models.CharField(max_length=64, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    source_language = models.CharField(max_length=2)
    canonical_slug = models.CharField(max_length=250, validators=[RegexValidator(r"^[a-z0-9]+(-[a-z0-9]+)*$")])
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="site_api_publications")
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    state = models.CharField(max_length=20, choices=State.choices, default=State.QUEUED)
    error_category = models.CharField(max_length=48, blank=True)
    remote_errors = models.JSONField(default=list, blank=True)
    provider_post_id = models.PositiveBigIntegerField(null=True, blank=True)
    provider_admin_path = models.CharField(max_length=240, blank=True)
    translation_readiness = models.JSONField(default=dict, blank=True)
    dispatched_at = models.DateTimeField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    reconciled_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                      related_name="site_api_reconciliations")
    reconciled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="publishing_unique_site_api_request"),
            models.UniqueConstraint(fields=["content_revision"], condition=Q(state__in=["queued", "sending", "outcome_unknown"]),
                                    name="publishing_one_unresolved_site_api_attempt"),
            models.CheckConstraint(condition=~Q(state__in=["succeeded", "reconciled_found"]) | Q(provider_post_id__isnull=False),
                                   name="publishing_site_api_receipt_complete"),
            models.CheckConstraint(condition=~Q(state__in=["sending", "succeeded", "outcome_unknown", "reconciled_found", "reconciled_absent"])
                                   | Q(sent_at__isnull=False), name="publishing_site_api_sent_recorded"),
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
        if (self.project.organization_id != self.organization_id or self.content_revision.project_id != self.project_id
            or self.assignment.organization_id != self.organization_id or self.assignment.connector_id != self.connector_id):
            raise ValidationError("Publication, assignment and content must belong to one organization and project.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "connector_id", "connector_revision", "assignment_id",
                    "content_revision_id", "content_sha256", "document", "document_sha256", "source_language",
                    "canonical_slug", "actor_id", "request_key", "created_at"))):
                raise ValidationError("Publication identity is immutable and its outcome only moves forward.")
        elif self.state != self.State.QUEUED:
            raise ValidationError("Publications start queued.")
        self.full_clean()
        return super().save(*args, **kwargs)
