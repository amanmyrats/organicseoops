from datetime import timedelta

from django import forms
from django.contrib import admin
from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.decorators import method_decorator
from django.views.decorators.debug import sensitive_post_parameters

from providers.services import _require_permission
from tenancy.admin import InspectOnlyAdmin
from tenancy.models import AuditEvent, AuditEventType
from .meta import callback_uri, lock_application, seal
from .meta_models import MetaApplication, MetaConnection, MetaIntent
from .meta_transport import MetaError


def _require_idle_application():
    if (MetaConnection.objects.filter(state__in=["selecting", "active"]).exists()
        or MetaIntent.objects.filter(Q(status="pending", expires_at__gt=timezone.now())
            | Q(status="consumed", used_at__gt=timezone.now() - timedelta(minutes=10))).exists()):
        raise ValidationError("Disconnect Meta connections and let pending consent expire before rotating the application.")


class MetaApplicationForm(forms.ModelForm):
    app_secret = forms.CharField(required=False, max_length=256, strip=False,
        widget=forms.PasswordInput(render_value=False), help_text="Write only. Leave blank to preserve the current secret.")

    class Meta:
        model = MetaApplication
        fields = ("app_id", "redirect_uri", "graph_version", "app_secret")

    def clean(self):
        data = super().clean()
        _require_idle_application()
        if data.get("redirect_uri"):
            callback_uri(data["redirect_uri"])
        secret = data.get("app_secret")
        if secret:
            if not secret.isascii() or not secret.isalnum():
                raise ValidationError("Enter the Meta app secret.")
            try:
                self.instance.encrypted_secret = seal("application", secret)
            except MetaError:
                raise ValidationError("Configure the private Meta encryption key before entering the app secret.") from None
        elif not self.instance.pk:
            raise ValidationError("Enter a Meta app secret; configure the private encryption key first.")
        return data


@admin.register(MetaApplication)
class MetaApplicationAdmin(admin.ModelAdmin):
    form = MetaApplicationForm
    fields = ("app_id", "redirect_uri", "graph_version", "app_secret", "revision", "updated_at")
    readonly_fields = ("revision", "updated_at")
    list_display = ("key", "app_id", "graph_version", "revision", "updated_at")

    def has_delete_permission(self, request, obj=None):
        return False

    def has_add_permission(self, request):
        return super().has_add_permission(request) and not MetaApplication.objects.exists()

    @method_decorator(sensitive_post_parameters("app_secret"))
    def changeform_view(self, request, object_id=None, form_url="", extra_context=None):
        return super().changeform_view(request, object_id, form_url, extra_context)

    def save_model(self, request, obj, form, change):
        with transaction.atomic():
            lock_application()
            _require_permission(request.user, "publishing.change_metaapplication" if change else "publishing.add_metaapplication")
            current = MetaApplication.objects.select_for_update().filter(key="primary").first()
            _require_idle_application()
            if (change and (current is None or current.pk != obj.pk or current.revision != obj.revision)
                or not change and current is not None):
                raise ValidationError("Application changed; reload before saving.")
            obj.revision = current.revision + 1 if current else 1
            obj.save()
            AuditEvent.objects.create(actor=request.user, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
                details={"kind": "meta_application", "revision": obj.revision})


@admin.register(MetaConnection)
class MetaConnectionAdmin(InspectOnlyAdmin):
    fields = ("organization", "project", "actor", "page_id", "page_name", "page_tasks", "instagram_username", "state",
              "revision", "verified_at", "disconnected_at", "disconnect_evidence")
    list_display = ("id", "organization_id", "project_id", "state", "revision")


from django.contrib import messages  # noqa: E402

from .site_api import assign, normalize_api_base, normalize_site_origin, revoke_assignment, seal as seal_site_api, verify_connector  # noqa: E402
from .site_api_models import SiteApiAssignment, SiteApiConnector, SiteApiPublication  # noqa: E402

SITE_API_IDENTITY = ("kind", "api_base_url", "site_url", "login_email")


class SiteApiConnectorForm(forms.ModelForm):
    password = forms.CharField(required=False, max_length=256, strip=False, widget=forms.PasswordInput(render_value=False),
        help_text="Write only. Use a dedicated editorial (blogger/seo) account, never staff. Leave blank to keep the current password.")

    class Meta:
        model = SiteApiConnector
        fields = ("name", "kind", "api_base_url", "site_url", "login_email", "password", "default_author", "state")

    def clean(self):
        data = super().clean()
        for field, normalize in (("api_base_url", normalize_api_base), ("site_url", normalize_site_origin)):
            if data.get(field):
                try:
                    data[field] = normalize(data[field])
                except ValidationError as error:
                    self.add_error(field, error)
        password = data.get("password")
        if password:
            try:
                self.instance.encrypted_credentials = seal_site_api(data.get("login_email", ""), password)
            except ValidationError:
                raise ValidationError("Configure SITE_API_ENCRYPTION_KEYS before entering the password.") from None
        elif not self.instance.pk or data.get("login_email") != self.initial.get("login_email"):
            raise ValidationError("Enter the password for this login.")
        return data


@admin.register(SiteApiConnector)
class SiteApiConnectorAdmin(admin.ModelAdmin):
    form = SiteApiConnectorForm
    fields = ("name", "kind", "api_base_url", "site_url", "login_email", "password", "default_author", "state",
              "revision", "verified_revision", "verified_at", "remote_role", "languages", "verification_error", "updated_at")
    readonly_fields = ("revision", "verified_revision", "verified_at", "remote_role", "languages", "verification_error", "updated_at")
    list_display = ("name", "site_url", "api_base_url", "state", "revision", "verified_revision", "verification_error")
    actions = ("verify_connectors",)

    def has_delete_permission(self, request, obj=None):
        return False

    @method_decorator(sensitive_post_parameters("password"))
    def changeform_view(self, request, object_id=None, form_url="", extra_context=None):
        return super().changeform_view(request, object_id, form_url, extra_context)

    def save_model(self, request, obj, form, change):
        with transaction.atomic():
            _require_permission(request.user, "publishing.change_siteapiconnector" if change else "publishing.add_siteapiconnector")
            if change:
                current = SiteApiConnector.objects.select_for_update().get(pk=obj.pk)
                if current.revision != obj.revision:
                    raise ValidationError("Connector changed; reload before saving.")
                if form.cleaned_data.get("password") or any(getattr(current, field) != getattr(obj, field) for field in SITE_API_IDENTITY):
                    obj.revision = current.revision + 1
            obj.save()
            AuditEvent.objects.create(actor=request.user, event_type=AuditEventType.PLATFORM_CREDENTIAL_UPDATED,
                details={"kind": "site_api_connector", "connector_id": obj.pk, "revision": obj.revision})

    @admin.action(description="Verify login and API contract (one live login request)")
    def verify_connectors(self, request, queryset):
        for connector in queryset[:10]:
            result = verify_connector(connector_id=connector.pk, actor=request.user)
            if result.usable:
                self.message_user(request, f"{result.name}: verified as {result.remote_role}, languages {', '.join(result.languages)}.")
            else:
                self.message_user(request, f"{result.name}: not verified ({result.verification_error or 'disabled'}).",
                                  level=messages.WARNING)


class SiteApiAssignmentForm(forms.ModelForm):
    class Meta:
        model = SiteApiAssignment
        fields = ("connector", "organization", "note")


@admin.register(SiteApiAssignment)
class SiteApiAssignmentAdmin(admin.ModelAdmin):
    form = SiteApiAssignmentForm
    list_display = ("id", "connector", "organization", "assigned_by", "assigned_at", "revoked_at", "revoke_reason")
    list_filter = ("revoked_at",)
    actions = ("revoke_assignments",)

    def get_readonly_fields(self, request, obj=None):
        return ("connector", "organization", "note", "assigned_by", "assigned_at", "revoked_at", "revoked_by",
                "revoke_reason") if obj else ()

    def has_change_permission(self, request, obj=None):
        return obj is None and super().has_change_permission(request, obj)

    def has_delete_permission(self, request, obj=None):
        return False

    def save_model(self, request, obj, form, change):
        if change:
            raise ValidationError("Assignments are only revoked.")
        row = assign(connector_id=obj.connector_id, organization_id=obj.organization_id, actor=request.user, note=obj.note)
        obj.pk, obj.assigned_by, obj.assigned_at, obj._state.adding = row.pk, row.assigned_by, row.assigned_at, False

    @admin.action(description="Revoke selected assignments (queued drafts are cancelled)")
    def revoke_assignments(self, request, queryset):
        for row in queryset.filter(revoked_at__isnull=True)[:50]:
            revoke_assignment(assignment_id=row.pk, actor=request.user)
        self.message_user(request, "Selected assignments revoked.")


@admin.register(SiteApiPublication)
class SiteApiPublicationAdmin(InspectOnlyAdmin):
    fields = ("organization", "project", "connector", "connector_revision", "content_revision", "source_language",
              "canonical_slug", "state", "error_category", "remote_errors", "provider_post_id", "provider_admin_path",
              "sent_at", "completed_at")
    list_display = ("id", "organization_id", "project_id", "connector", "state", "provider_post_id", "created_at")
