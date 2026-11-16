"""P3A-11aa: versioned first-party consent policy, pseudonymous consent records and consented acquisition attribution.

No third-party tags, fingerprinting, IP or user-agent storage. Optional categories default off everywhere.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

CATEGORIES = {
    "necessary": "Sign-in, security, billing and your saved consent choice. Always on.",
    "analytics": "First-party, server-side counts of public page views, CTA selections and consented acquisition source.",
    "marketing": "Not used: no advertising or remarketing tags are installed.",
}
DRAFT_LABEL = "Draft consent policy pending legal confirmation"
TOKEN = RegexValidator(r"^[a-z0-9][a-z0-9._-]{0,63}$")


def draft_region_defaults():
    return {"default": {"analytics": False, "marketing": False}}


class ConsentPolicyVersion(models.Model):
    class State(models.TextChoices):
        DRAFT = "draft", "Draft (pending legal confirmation)"
        PUBLISHED = "published", "Published"

    version = models.PositiveIntegerField(unique=True)
    state = models.CharField(max_length=10, choices=State.choices, default=State.DRAFT)
    region_defaults = models.JSONField(default=draft_region_defaults)
    record_retention_days = models.PositiveIntegerField(default=395)
    attribution_retention_days = models.PositiveIntegerField(default=395)
    effective_at = models.DateTimeField(null=True, blank=True)
    confirmation_reference = models.CharField(max_length=64, blank=True,
        validators=[RegexValidator(r"^([A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$")])
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="consent_policy_drafts")
    created_at = models.DateTimeField(auto_now_add=True)
    published_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                     related_name="consent_policy_publications")
    published_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-version"]
        constraints = [models.CheckConstraint(condition=Q(state="draft", published_at__isnull=True)
            | Q(state="published", published_at__isnull=False, effective_at__isnull=False) & ~Q(confirmation_reference=""),
            name="tenancy_consent_policy_publication_complete")]

    def clean(self):
        defaults = self.region_defaults
        if (type(defaults) is not dict or "default" not in defaults or len(defaults) > 50
            or any(type(region) is not str or not (region == "default" or len(region) == 2 and region.isupper())
                   or type(choice) is not dict or set(choice) != {"analytics", "marketing"}
                   or any(type(value) is not bool for value in choice.values())
                   for region, choice in defaults.items())):
            raise ValidationError("Region defaults map 'default' or ISO country codes to analytics/marketing booleans.")
        if any(choice["marketing"] for choice in defaults.values()):
            raise ValidationError("Marketing stays off: no marketing tags exist.")
        if not 30 <= self.record_retention_days <= 760 or not 30 <= self.attribution_retention_days <= 760:
            raise ValidationError("Retention must be between 30 and 760 days.")

    def save(self, *args, **kwargs):
        if not self._state.adding and type(self).objects.filter(pk=self.pk, state="published").exists():
            raise ValidationError("Published consent policies are immutable; create a new draft version.")
        self.full_clean()
        return super().save(*args, **kwargs)


class ConsentRecord(models.Model):
    """One browser's choice under one policy version, addressed only by a digest of a random browser-held key."""
    key_digest = models.CharField(max_length=64, unique=True, validators=[RegexValidator(r"^[0-9a-f]{64}$")])
    policy_version = models.PositiveIntegerField(null=True, blank=True, help_text="Empty while only draft defaults exist")
    analytics = models.BooleanField(default=False)
    marketing = models.BooleanField(default=False)
    decided_at = models.DateTimeField(default=timezone.now)
    withdrawn_at = models.DateTimeField(null=True, blank=True)
    expires_at = models.DateTimeField(db_index=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(marketing=False), name="tenancy_consent_no_marketing")]


class AcquisitionAttribution(models.Model):
    """First consented touch for one self-registered account; unknown when absent, never inferred."""
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="acquisition_attribution")
    consent_record = models.ForeignKey(ConsentRecord, null=True, on_delete=models.SET_NULL, related_name="attributions")
    policy_version = models.PositiveIntegerField(null=True, blank=True)
    source = models.CharField(max_length=64, blank=True, validators=[TOKEN])
    medium = models.CharField(max_length=64, blank=True, validators=[TOKEN])
    campaign = models.CharField(max_length=64, blank=True, validators=[TOKEN])
    term = models.CharField(max_length=64, blank=True, validators=[TOKEN])
    content = models.CharField(max_length=64, blank=True, validators=[TOKEN])
    referrer_host = models.CharField(max_length=253, blank=True)
    landing_route_id = models.CharField(max_length=32, blank=True, validators=[RegexValidator(r"^([A-Z][A-Z0-9_]{0,31})?$")])
    first_touch_on = models.DateField()
    recorded_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField(db_index=True)

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Attribution is recorded once.")
        self.full_clean()
        return super().save(*args, **kwargs)
