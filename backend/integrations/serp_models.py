"""Operator-owned DataForSEO configuration; customer evidence lives in scoped jobs."""
from datetime import timedelta
from decimal import Decimal
import re

from django.core.exceptions import ValidationError
from django.db import models
from django.utils import timezone


class SerpConfiguration(models.Model):
    key = models.CharField(max_length=8, unique=True, default="primary", editable=False)
    encrypted_credentials = models.TextField(editable=False)
    enabled = models.BooleanField(default=False)
    revision = models.PositiveIntegerField(default=1, editable=False)
    locations = models.JSONField(default=dict, help_text='Reviewed Google location codes mapped to labels, e.g. {"2840": "United States"}.')
    languages = models.JSONField(default=dict, help_text='Reviewed Google language codes mapped to labels, e.g. {"en": "English"}.')
    estimated_task_cost_usd = models.DecimalField(max_digits=10, decimal_places=6)
    monthly_exposure_usd = models.DecimalField(max_digits=10, decimal_places=6)
    budget_month = models.CharField(max_length=7, blank=True, editable=False)
    reserved_exposure_usd = models.DecimalField(max_digits=12, decimal_places=6, default=0, editable=False)
    reviewed_until = models.DateTimeField(help_text="Recheck provider capabilities/pricing within 30 days. This is an estimate, not a provider-enforced charge cap.")
    keyword_enabled = models.BooleanField(default=False)
    keyword_locations = models.JSONField(default=dict, blank=True, help_text="Separately reviewed Labs Google location codes/labels; SERP availability does not establish Labs availability.")
    keyword_languages = models.JSONField(default=dict, blank=True)
    keyword_estimated_cost_usd = models.DecimalField(max_digits=10, decimal_places=6, null=True, blank=True)
    keyword_reviewed_until = models.DateTimeField(null=True, blank=True)
    keyword_review_reference = models.CharField(max_length=100, blank=True,
        help_text="Non-secret P3A12- reference covering Labs access, first20-row pricing, terms, retention/export and metric definitions. Shared monthly exposure includes SERP and keyword requests.")
    backlink_enabled = models.BooleanField(default=False)
    backlink_estimated_cost_usd = models.DecimalField(max_digits=10, decimal_places=6, null=True, blank=True)
    backlink_reviewed_until = models.DateTimeField(null=True, blank=True)
    backlink_review_reference = models.CharField(max_length=100, blank=True,
        help_text="Non-secret P3A12- reference covering Backlinks index entitlement, first20-row pricing, exact-host coverage, permitted anchor/URL retention and customer export.")
    traffic_enabled = models.BooleanField(default=False)
    traffic_estimated_cost_usd = models.DecimalField(max_digits=10, decimal_places=6, null=True, blank=True)
    traffic_reviewed_until = models.DateTimeField(null=True, blank=True)
    traffic_review_reference = models.CharField(max_length=100, blank=True,
        help_text="Non-secret P3A12- reference covering Labs traffic-estimation access, one-target pricing, commercial justification, terms, retention/export and the etv definition. Markets reuse the reviewed Labs keyword locations/languages.")
    updated_at = models.DateTimeField(auto_now=True)

    def clean(self):
        if self.key != "primary" or not self.encrypted_credentials.startswith("v1:"):
            raise ValidationError("Use encrypted operator credentials.")
        for values, pattern in ((self.locations, r"[1-9][0-9]{0,8}"), (self.languages, r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?")):
            if (type(values) is not dict or not 1 <= len(values) <= 100
                or any(type(key) is not str or not re.fullmatch(pattern, key) or type(label) is not str
                    or not 1 <= len(label) <= 100 or any(ord(c) < 32 for c in label) for key, label in values.items())):
                raise ValidationError("Provide bounded explicitly reviewed provider codes and labels.")
        if (not isinstance(self.estimated_task_cost_usd, Decimal) or not isinstance(self.monthly_exposure_usd, Decimal)
            or not Decimal("0") < self.estimated_task_cost_usd <= self.monthly_exposure_usd <= Decimal("1000")):
            raise ValidationError("Choose a positive per-task estimate and monthly exposure of at most USD1000.")
        if self.enabled and (self.reviewed_until is None or not timezone.is_aware(self.reviewed_until)
            or not timezone.now() < self.reviewed_until <= timezone.now() + timedelta(days=30)):
            raise ValidationError("Enabled provider configuration needs a current review expiring within 30 days.")
        if self.keyword_enabled:
            for values, pattern in ((self.keyword_locations, r"[1-9][0-9]{0,8}"), (self.keyword_languages, r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?")):
                if (type(values) is not dict or not 1 <= len(values) <= 100
                    or any(type(key) is not str or not re.fullmatch(pattern, key) or type(label) is not str
                        or not 1 <= len(label) <= 100 or any(ord(c) < 32 for c in label) for key, label in values.items())):
                    raise ValidationError("Review Labs-specific market/language codes and labels.")
            if (not isinstance(self.keyword_estimated_cost_usd, Decimal)
                or not Decimal("0") < self.keyword_estimated_cost_usd <= self.monthly_exposure_usd
                or self.keyword_reviewed_until is None or not timezone.is_aware(self.keyword_reviewed_until)
                or not timezone.now() < self.keyword_reviewed_until <= timezone.now() + timedelta(days=30)
                or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", self.keyword_review_reference)):
                raise ValidationError("Labs needs a positive first20-row price and current access/terms/retention review reference expiring within30 days.")
        if self.backlink_enabled and (not isinstance(self.backlink_estimated_cost_usd, Decimal)
            or not Decimal("0") < self.backlink_estimated_cost_usd <= self.monthly_exposure_usd
            or self.backlink_reviewed_until is None or not timezone.is_aware(self.backlink_reviewed_until)
            or not timezone.now() < self.backlink_reviewed_until <= timezone.now() + timedelta(days=30)
            or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", self.backlink_review_reference)):
            raise ValidationError("Backlinks needs a positive first20-row price and current access/coverage/terms/export review expiring within30 days.")
        if self.traffic_enabled and (not isinstance(self.traffic_estimated_cost_usd, Decimal)
            or not Decimal("0") < self.traffic_estimated_cost_usd <= self.monthly_exposure_usd
            or self.traffic_reviewed_until is None or not timezone.is_aware(self.traffic_reviewed_until)
            or not timezone.now() < self.traffic_reviewed_until <= timezone.now() + timedelta(days=30)
            or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", self.traffic_review_reference)
            or type(self.keyword_locations) is not dict or not self.keyword_locations
            or type(self.keyword_languages) is not dict or not self.keyword_languages):
            raise ValidationError("Traffic estimates need a positive one-target price, reviewed Labs markets/languages and a current commercial/terms/export review expiring within30 days.")

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)
