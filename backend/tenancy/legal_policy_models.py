"""P02-06c: versioned operator legal identity and retention policy; only published versions take effect."""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

# Data class → (label, draft days, minimum, maximum). Drafts are recommendations pending legal confirmation.
RETENTION_CLASSES = {
    "customer_content": ("Customer project content after access lapses", 90, 30, 3650),
    "crawl_artifacts": ("Crawl and rendering artifacts", 90, 7, 3650),
    "provider_observations": ("Imported provider observations", 365, 30, 3650),
    "audit": ("Security and audit events", 730, 365, 3650),
    "billing": ("Billing and tax records", 2555, 365, 3650),
    "backups": ("Encrypted backups", 35, 7, 365),
    "export_copies": ("Completed private export copies", 7, 1, 90),
    "public_contact": ("Public contact requests", 90, 1, 365),
    "trial_identity": ("Retained trial-eligibility identity", 365, 30, 3650),
}
EXPORT_CLASSES = ("projects", "configuration", "jobs", "findings", "content", "integrations_metadata",
                  "publications", "audit_events", "artifacts")
DRAFT_LABEL = "Draft defaults pending legal confirmation"


def draft_retention():
    return {name: days for name, (_label, days, _low, _high) in RETENTION_CLASSES.items()}


class LegalPolicyVersion(models.Model):
    class State(models.TextChoices):
        DRAFT = "draft", "Draft (pending legal confirmation)"
        PUBLISHED = "published", "Published"

    version = models.PositiveIntegerField(unique=True)
    state = models.CharField(max_length=10, choices=State.choices, default=State.DRAFT)
    legal_entity_name = models.CharField(max_length=200, blank=True)
    legal_entity_address = models.CharField(max_length=500, blank=True)
    jurisdiction = models.CharField(max_length=100, blank=True)
    legal_contact_email = models.EmailField(blank=True)
    privacy_contact_email = models.EmailField(blank=True)
    retention_days = models.JSONField(default=draft_retention)
    export_inclusions = models.JSONField(default=list, blank=True)
    organization_closure_enabled = models.BooleanField(default=False)
    account_closure_enabled = models.BooleanField(default=False)
    # Legal hold: retention-driven deletion pauses while set; closure itself remains available.
    legal_hold = models.BooleanField(default=False)
    effective_at = models.DateTimeField(null=True, blank=True)
    confirmation_reference = models.CharField(max_length=64, blank=True,
        validators=[RegexValidator(r"^([A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$")],
        help_text="Counsel/operator review reference recorded when publishing.")
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="legal_policy_drafts")
    created_at = models.DateTimeField(auto_now_add=True)
    published_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                     related_name="legal_policy_publications")
    published_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-version"]
        constraints = [models.CheckConstraint(condition=Q(state="draft", published_at__isnull=True, published_by__isnull=True)
            | Q(state="published", published_at__isnull=False, published_by__isnull=False, effective_at__isnull=False)
            & ~Q(confirmation_reference="") & ~Q(legal_entity_name="") & ~Q(legal_contact_email=""),
            name="tenancy_legal_policy_publication_complete")]

    def clean(self):
        retention = self.retention_days
        if (type(retention) is not dict or set(retention) != set(RETENTION_CLASSES)
            or any(type(days) is not int or not RETENTION_CLASSES[name][2] <= days <= RETENTION_CLASSES[name][3]
                   for name, days in retention.items())):
            raise ValidationError("Set every retention class within its allowed range.")
        if (type(self.export_inclusions) is not list or len(set(self.export_inclusions)) != len(self.export_inclusions)
            or not set(self.export_inclusions) <= set(EXPORT_CLASSES)):
            raise ValidationError("Choose export inclusions from the reviewed list.")
        if self.effective_at is not None and not timezone.is_aware(self.effective_at):
            raise ValidationError("Effective date must be timezone-aware.")

    def save(self, *args, **kwargs):
        if not self._state.adding and type(self).objects.filter(pk=self.pk, state="published").exists():
            raise ValidationError("Published policy versions are immutable; create a new draft version.")
        self.full_clean()
        return super().save(*args, **kwargs)
