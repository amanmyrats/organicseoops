"""Operator-owned DataForSEO configuration; customer evidence lives in scoped jobs."""
from datetime import date, timedelta
from decimal import Decimal
import re
from urllib.parse import urlsplit

from django.core.exceptions import ValidationError
from django.db import models
from django.utils import timezone

# CI-03 C03.4b1: the organic CTR-by-position table is operator input. No numbers ship with the code; it covers the
# collected SERP depth (positions 1–10).
CTR_POSITIONS = tuple(str(position) for position in range(1, 11))
_CTR_KEYS = {"version", "as_of", "source", "source_url", "rates"}
_CTR_RATE = re.compile(r"0(?:\.[0-9]{1,6})?|1(?:\.0{1,6})?")
_CTR_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}")


def parse_ctr_curve(value):
    """The operator-entered CTR table, or None when empty; raises ValidationError when malformed.

    Shape: {"version", "as_of" (YYYY-MM-DD, not in the future), "source" (label), "source_url" (optional https URL),
    "rates": {"1": "<decimal 0–1>", …, "10": …}} with rates as decimal strings and position 1 above 0. Without a
    `source_url` the table is served as pending confirmation.
    """
    if value in (None, {}):
        return None
    invalid = ValidationError("Enter the CTR table as version, as_of, source, optional https source_url and rates "
                              "for positions 1-10 as decimal strings between 0 and 1.")
    if type(value) is not dict or not set(value) <= _CTR_KEYS or not _CTR_KEYS - {"source_url"} <= set(value):
        raise invalid
    version, as_of, source = value["version"], value["as_of"], value["source"]
    source_url, rates = value.get("source_url"), value["rates"]
    if (type(version) is not str or not _CTR_VERSION.fullmatch(version)
            or type(as_of) is not str or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", as_of)
            or type(source) is not str or not 1 <= len(source.strip()) <= 200 or len(source) > 200
            or any(ord(c) < 32 for c in source)
            or type(rates) is not dict or set(rates) != set(CTR_POSITIONS)
            or any(type(rate) is not str or not _CTR_RATE.fullmatch(rate) for rate in rates.values())):
        raise invalid
    try:
        dated = date.fromisoformat(as_of)
    except ValueError:
        raise invalid from None
    if dated > timezone.now().date():
        raise invalid
    if source_url is not None:
        try:
            parts = urlsplit(source_url) if type(source_url) is str else None
        except ValueError:
            parts = None
        if (parts is None or len(source_url) > 500 or parts.scheme != "https" or not parts.hostname
                or any(ord(c) < 33 for c in source_url)):
            raise invalid
    parsed = {position: Decimal(rates[position]) for position in CTR_POSITIONS}
    if parsed["1"] <= 0:
        raise invalid
    return {"version": version, "as_of": as_of, "source": source.strip(), "source_url": source_url,
            "confirmed": source_url is not None, "rates": {int(position): rate for position, rate in parsed.items()}}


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
    # CI-18 C18.1b: Google Maps grid rank runs. The per-request price is operator input pending confirmation against
    # DataForSEO pricing; a run reserves points x price. Languages reuse the reviewed SERP languages.
    maps_enabled = models.BooleanField(default=False)
    maps_price_per_request_usd = models.DecimalField(max_digits=10, decimal_places=6, null=True, blank=True,
        help_text="Pending confirmation: DataForSEO Google Maps Live Advanced price per request (depth 20 = one SERP). "
                  "Enter the price from the provider's pricing page; a grid run reserves points x this price.")
    maps_reviewed_until = models.DateTimeField(null=True, blank=True)
    maps_review_reference = models.CharField(max_length=100, blank=True,
        help_text="Non-secret P3A12- reference covering Maps Live access, per-request pricing, terms and retention of place names/ids.")
    # CI-19 C19.1b: DataForSEO Backlinks bulk domain rank + bulk spam score runs (two requests per run). Prices are
    # operator input pending confirmation against DataForSEO Backlinks pricing; each request reserves
    # request price + targets x per-target price.
    domain_metrics_enabled = models.BooleanField(default=False)
    domain_metrics_price_per_request_usd = models.DecimalField(max_digits=10, decimal_places=6, null=True, blank=True,
        help_text="Pending confirmation: DataForSEO Backlinks bulk_ranks / bulk_spam_score price per request. "
                  "Enter the price from the provider's Backlinks pricing page.")
    domain_metrics_price_per_target_usd = models.DecimalField(max_digits=10, decimal_places=6, default=Decimal("0"),
        help_text="Pending confirmation: any extra price per target in one bulk request (0 when the provider charges per request only).")
    domain_metrics_reviewed_until = models.DateTimeField(null=True, blank=True)
    domain_metrics_review_reference = models.CharField(max_length=100, blank=True,
        help_text="Non-secret P3A12- reference covering Backlinks bulk rank/spam score access, pricing, terms, retention/export and the metric definitions.")
    ctr_curve = models.JSONField(default=dict, blank=True,
        help_text='Optional organic CTR-by-position table used for rank tracking visibility %. Shape: {"version": "LABEL", '
                  '"as_of": "YYYY-MM-DD", "source": "PUBLISHER AND STUDY", "source_url": "https://PUBLISHED-TABLE-URL", '
                  '"rates": {"1": "DECIMAL 0-1", ..., "10": "DECIMAL 0-1"}} with rates as decimal strings. Without source_url the '
                  "table is shown as pending confirmation. Leave {} for no table: visibility stays unavailable.")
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
        if self.maps_enabled and (not isinstance(self.maps_price_per_request_usd, Decimal)
            or not Decimal("0") < self.maps_price_per_request_usd <= self.monthly_exposure_usd
            or self.maps_reviewed_until is None or not timezone.is_aware(self.maps_reviewed_until)
            or not timezone.now() < self.maps_reviewed_until <= timezone.now() + timedelta(days=30)
            or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", self.maps_review_reference)):
            raise ValidationError("Maps grid runs need a positive per-request price and a current access/pricing/terms review expiring within 30 days.")
        if self.domain_metrics_enabled and (not isinstance(self.domain_metrics_price_per_request_usd, Decimal)
            or not isinstance(self.domain_metrics_price_per_target_usd, Decimal)
            or not Decimal("0") < self.domain_metrics_price_per_request_usd <= self.monthly_exposure_usd
            or not Decimal("0") <= self.domain_metrics_price_per_target_usd <= self.monthly_exposure_usd
            or self.domain_metrics_reviewed_until is None or not timezone.is_aware(self.domain_metrics_reviewed_until)
            or not timezone.now() < self.domain_metrics_reviewed_until <= timezone.now() + timedelta(days=30)
            or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", self.domain_metrics_review_reference)):
            raise ValidationError("Domain rank and spam score runs need a positive per-request price, a per-target price of 0 or more and a current access/pricing/terms review expiring within 30 days.")
        parse_ctr_curve(self.ctr_curve)

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)
