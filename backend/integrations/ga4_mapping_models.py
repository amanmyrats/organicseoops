"""P06-05c: an owner/admin's explicit confirmation that one GA4 web stream serves only one verified origin."""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

from tenancy.models import normalize_origin

ATTESTATION = ("This GA4 web stream collects only this exact verified origin (scheme, host and default port); "
               "no other host, subdomain or app sends data to it.")


class GA4StreamOriginMapping(models.Model):
    class State(models.TextChoices):
        ACTIVE = "active", "Confirmed"
        REVOKED = "revoked", "Revoked"

    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT)
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="ga4_stream_mappings")
    connection = models.ForeignKey("integrations.IntegrationConnection", on_delete=models.PROTECT, related_name="ga4_stream_mappings")
    property_id = models.CharField(max_length=20, validators=[RegexValidator(r"^[1-9][0-9]{0,19}$")])
    stream_id = models.CharField(max_length=20, validators=[RegexValidator(r"^[1-9][0-9]{0,19}$")])
    origin = models.URLField(max_length=512)
    attestation = models.CharField(max_length=300)
    state = models.CharField(max_length=8, choices=State.choices, default=State.ACTIVE)
    revision = models.PositiveIntegerField(default=1)
    confirmed_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="ga4_stream_confirmations")
    confirmed_at = models.DateTimeField()
    revoked_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                   related_name="ga4_stream_revocations")
    revoked_at = models.DateTimeField(null=True, blank=True)
    revocation_reason = models.CharField(max_length=40, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["connection", "origin"], condition=Q(state="active"),
                                    name="integrations_one_active_ga4_origin_mapping"),
            models.UniqueConstraint(fields=["connection", "stream_id"], condition=Q(state="active"),
                                    name="integrations_one_active_ga4_stream_mapping"),
            models.CheckConstraint(condition=Q(state="active", revoked_at__isnull=True, revoked_by__isnull=True)
                | Q(state="revoked", revoked_at__isnull=False), name="integrations_ga4_mapping_state_valid"),
        ]

    def clean(self):
        if (self.project.organization_id != self.organization_id or self.connection.project_id != self.project_id
            or self.connection.provider != "google_analytics_4" or self.connection.external_property_id != self.property_id
            or normalize_origin(self.origin) != self.origin or not self.origin.startswith("https://")
            or self.attestation != ATTESTATION or not timezone.is_aware(self.confirmed_at)):
            raise ValidationError("A stream mapping binds one project GA4 property stream to one exact HTTPS origin.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (previous.state == self.State.REVOKED or self.revision != previous.revision + 1
                or any(getattr(self, field) != getattr(previous, field) for field in (
                    "organization_id", "project_id", "connection_id", "property_id", "stream_id", "origin",
                    "attestation", "confirmed_by_id", "confirmed_at"))):
                raise ValidationError("A confirmed mapping can only be revoked; confirm again for a change.")
        self.full_clean()
        return super().save(*args, **kwargs)
