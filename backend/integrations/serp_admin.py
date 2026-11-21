import json

from django import forms
from django.contrib import admin
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils.decorators import method_decorator
from django.views.decorators.debug import sensitive_post_parameters

from providers.services import _provider_cipher, _require_permission
from tenancy.models import AuditEvent, AuditEventType
from .serp_models import SerpConfiguration


class SerpConfigurationForm(forms.ModelForm):
    api_login = forms.CharField(required=False, max_length=256, widget=forms.PasswordInput(render_value=False))
    api_password = forms.CharField(required=False, max_length=512, strip=False, widget=forms.PasswordInput(render_value=False),
        help_text="Both credential fields are write only. Leave both blank to preserve them.")

    class Meta:
        model = SerpConfiguration
        fields = ("api_login", "api_password", "enabled", "locations", "languages", "estimated_task_cost_usd",
            "monthly_exposure_usd", "reviewed_until", "keyword_enabled", "keyword_locations", "keyword_languages",
            "keyword_estimated_cost_usd", "keyword_reviewed_until", "keyword_review_reference", "backlink_enabled",
            "backlink_estimated_cost_usd", "backlink_reviewed_until", "backlink_review_reference", "traffic_enabled",
            "traffic_estimated_cost_usd", "traffic_reviewed_until", "traffic_review_reference", "maps_enabled",
            "maps_price_per_request_usd", "maps_reviewed_until", "maps_review_reference", "domain_metrics_enabled",
            "domain_metrics_price_per_request_usd", "domain_metrics_price_per_target_usd", "domain_metrics_reviewed_until",
            "domain_metrics_review_reference", "ctr_curve")
        labels = {"enabled": "SERP observations enabled",
            "ctr_curve": "Organic CTR table by position (optional operator input, positions 1-10)",
            "monthly_exposure_usd": "Shared DataForSEO monthly estimated exposure, USD",
            "keyword_enabled": "Labs keyword discovery enabled", "backlink_enabled": "Backlinks index observations enabled",
            "traffic_enabled": "Labs organic traffic estimates enabled (optional, pending commercial confirmation)",
            "maps_enabled": "Google Maps grid rank runs enabled (optional, price pending confirmation)",
            "maps_price_per_request_usd": "Maps price per request, USD (pending confirmation)",
            "domain_metrics_enabled": "Backlinks domain rank and spam score runs enabled (optional, price pending confirmation)",
            "domain_metrics_price_per_request_usd": "Domain rank / spam score price per request, USD (pending confirmation)",
            "domain_metrics_price_per_target_usd": "Domain rank / spam score price per target, USD (pending confirmation)"}
        help_texts = {"monthly_exposure_usd": "One customer-free reservation counter for SERP, Labs keywords, Backlinks index, traffic-estimate, Maps grid and domain rank/spam score requests. Reservations survive cancellation, deletion and credential/configuration changes. This is not a provider-enforced actual charge cap."}

    def clean(self):
        data = super().clean()
        login, password = data.get("api_login"), data.get("api_password")
        if login or password:
            if (not login or not password or ":" in login
                or any(ord(c) < 33 or ord(c) > 126 for c in login + password)):
                raise ValidationError("Enter both API login and password using printable credential characters.")
            self.instance.encrypted_credentials = "v1:" + _provider_cipher().encrypt(
                json.dumps([login, password], separators=(",", ":")).encode()).decode()
        elif not self.instance.pk:
            raise ValidationError("Configure private PROVIDER_ENCRYPTION_KEYS, then enter both API credentials.")
        return data


@admin.register(SerpConfiguration)
class SerpConfigurationAdmin(admin.ModelAdmin):
    form = SerpConfigurationForm
    readonly_fields = ("revision", "updated_at", "budget_month", "reserved_exposure_usd")
    list_display = ("key", "enabled", "keyword_enabled", "backlink_enabled", "traffic_enabled", "maps_enabled", "domain_metrics_enabled", "revision", "reviewed_until", "keyword_reviewed_until", "backlink_reviewed_until", "traffic_reviewed_until", "maps_reviewed_until", "domain_metrics_reviewed_until")

    def has_add_permission(self, request):
        return super().has_add_permission(request) and not SerpConfiguration.objects.exists()

    def has_delete_permission(self, request, obj=None):
        return False

    @method_decorator(sensitive_post_parameters("api_login", "api_password"))
    def changeform_view(self, request, object_id=None, form_url="", extra_context=None):
        return super().changeform_view(request, object_id, form_url, extra_context)

    def save_model(self, request, obj, form, change):
        from django.db import connection
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_advisory_xact_lock(%s)", [1740174332])
            _require_permission(request.user, "integrations.change_serpconfiguration" if change else "integrations.add_serpconfiguration")
            current = SerpConfiguration.objects.select_for_update().filter(key="primary").first()
            if (change and (current is None or current.pk != obj.pk or current.revision != obj.revision)
                or not change and current is not None):
                raise ValidationError("Configuration changed; reload before saving.")
            obj.revision = current.revision + 1 if current else 1
            if current:
                obj.budget_month, obj.reserved_exposure_usd = current.budget_month, current.reserved_exposure_usd
            obj.save()
            AuditEvent.objects.create(actor=request.user, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
                details={"kind": "dataforseo_serp", "revision": obj.revision})
