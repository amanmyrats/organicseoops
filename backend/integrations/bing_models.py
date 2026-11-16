"""Bing Webmaster consent and credentials; never exported as customer content.

Bing documents no remote revocation endpoint, so disconnecting deletes the local credential
immediately and the customer removes the OAuth client or API key in Bing Webmaster settings.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

from tenancy.models import normalize_origin


class BingWebmasterApplication(models.Model):
    key = models.CharField(max_length=8, unique=True, default="primary", editable=False)
    client_id = models.CharField(max_length=128)
    redirect_uri = models.URLField(max_length=512)
    encrypted_secret = models.TextField(max_length=8192, editable=False)
    revision = models.PositiveIntegerField(default=1)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(key="primary", encrypted_secret__startswith="v1:"),
            name="integrations_bing_app_valid")]

    def clean(self):
        from .bing_auth import callback_uri, credential
        credential(self.client_id, limit=128)
        callback_uri(self.redirect_uri)
        if self.key != "primary" or not self.encrypted_secret.startswith("v1:"):
            raise ValidationError("Bing application credentials must be encrypted.")

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)


class BingWebmasterIntent(models.Model):
    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    application = models.ForeignKey(BingWebmasterApplication, on_delete=models.PROTECT)
    app_revision = models.PositiveIntegerField()
    origin = models.URLField(max_length=512)
    state_digest = models.CharField(max_length=64, unique=True, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    session_digest = models.CharField(max_length=64, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    status = models.CharField(max_length=12, default="pending", choices=[("pending", "Pending"), ("consumed", "Consumed"), ("denied", "Denied")])
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True, blank=True)
    user_reported_revoked_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(status="pending", used_at__isnull=True)
            | Q(status__in=["consumed", "denied"], used_at__isnull=False), name="integrations_bing_intent_valid")]

    def clean(self):
        if self.project_id and self.organization_id != self.project.organization_id:
            raise ValidationError("Bing consent must stay within one organization and project.")
        if normalize_origin(self.origin) != self.origin or not timezone.is_aware(self.expires_at):
            raise ValidationError("Bing consent requires an exact origin and aware expiry.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.status != "pending" or self.status not in {"consumed", "denied"}
                or any(getattr(previous, field) != getattr(self, field) for field in (
                    "organization_id", "project_id", "actor_id", "application_id", "app_revision", "origin",
                    "state_digest", "session_digest", "expires_at", "created_at"))):
                raise ValidationError("Consent identity and terminal outcome cannot change.")
        self.full_clean()
        return super().save(*args, **kwargs)


class BingWebmasterGrant(models.Model):
    class State(models.TextChoices):
        VERIFYING = "verifying", "Verifying site"
        ACTIVE = "active", "Active"
        REVOKED = "revoked", "Locally deleted"

    class Kind(models.TextChoices):
        OAUTH = "oauth", "OAuth"
        API_KEY = "api_key", "API key"

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    kind = models.CharField(max_length=8, choices=Kind.choices)
    intent = models.OneToOneField(BingWebmasterIntent, on_delete=models.PROTECT, null=True, blank=True)
    application = models.ForeignKey(BingWebmasterApplication, on_delete=models.PROTECT, null=True, blank=True)
    connection = models.ForeignKey("integrations.IntegrationConnection", on_delete=models.PROTECT, null=True, blank=True)
    origin = models.URLField(max_length=512)
    site_url = models.CharField(max_length=512, blank=True)
    encrypted_credentials = models.TextField(max_length=16384, blank=True)
    expires_at = models.DateTimeField(null=True, blank=True)
    refresh_started_at = models.DateTimeField(null=True, blank=True)
    scope = models.CharField(max_length=32, default="webmaster.read")
    state = models.CharField(max_length=12, choices=State.choices, default=State.VERIFYING)
    revision = models.PositiveIntegerField(default=0)
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["verifying", "active"], revoked_at__isnull=True,
                    encrypted_credentials__startswith="v1:")
                | Q(state="revoked", revoked_at__isnull=False, encrypted_credentials="", site_url=""),
                name="integrations_bing_grant_valid"),
            models.CheckConstraint(condition=Q(kind="oauth", intent__isnull=False, application__isnull=False)
                | Q(kind="api_key", intent__isnull=True, application__isnull=True, expires_at__isnull=True),
                name="integrations_bing_grant_kind_valid"),
        ]

    def clean(self):
        if self.connection_id and (self.connection.project_id != self.project_id
            or self.connection.provider != "bing_webmaster" or self.connection.external_property_id != self.origin):
            raise ValidationError("Bing connection must match its exact project origin.")
        if self.organization_id != self.project.organization_id or (self.intent_id and any((
            self.intent.organization_id != self.organization_id, self.intent.project_id != self.project_id,
            self.intent.actor_id != self.actor_id, self.intent.application_id != self.application_id,
            self.intent.origin != self.origin, self.intent.status != "consumed"))):
            raise ValidationError("Bing grant identity must match its consumed consent.")
        if (self.scope != "webmaster.read" or normalize_origin(self.origin) != self.origin
            or self.expires_at is not None and not timezone.is_aware(self.expires_at)):
            raise ValidationError("Bing grants require exact-origin read-only scope.")
        if self.state == self.State.ACTIVE and (not self.site_url or normalize_origin(self.site_url) != self.origin):
            raise ValidationError("Active Bing grants require a verified exact site.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.REVOKED or self.revision != previous.revision + 1
                or any(getattr(previous, field) != getattr(self, field) for field in (
                    "organization_id", "project_id", "actor_id", "kind", "intent_id", "application_id", "origin", "scope", "created_at"))):
                raise ValidationError("Bing grant identity and revision cannot change.")
        self.full_clean()
        return super().save(*args, **kwargs)
