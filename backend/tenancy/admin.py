from django.contrib import admin
from . import support_admin
from . import public_contact_admin
from . import staff_notice_admin
from . import staff_feedback_admin
from . import staff_receipt_admin
from . import trial_correction_admin
from . import staff_subscription_admin
from . import staff_subscription_history_admin
from . import staff_cancellation_admin
from . import staff_checkout_admin
from . import staff_checkout_link_admin
from . import staff_first_active_admin

from .models import (
    AutomaticTrialEligibility,
    AuditEvent,
    DomainAlias,
    EmailFeedbackReceipt,
    EmailSuppression,
    Organization,
    OrganizationBillingCancellation,
    OrganizationCustomerExport,
    OrganizationInvitation,
    OrganizationMembership,
    OrganizationNotice,
    OrganizationTrial,
    PaddleSubscription,
    PaddleSubscriptionHistory,
    PaddleSellerConfiguration,
    PaddleCheckoutAttempt,
    PaddleCheckoutLinkReceipt,
    PaddleFirstActiveObservation,
    PaddleWebhookReceipt,
    OwnershipTransfer,
    Project,
    ProjectConfiguration,
    ProjectMembership,
    ProjectOriginVerification,
    PublicAnalyticsConsentEpoch,
    PublicAnalyticsObservation,
)


class InspectOnlyAdmin(admin.ModelAdmin):
    """Operational inspection; tenant mutations use audited, locked services."""

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(Organization)
class OrganizationAdmin(InspectOnlyAdmin):
    list_display = ("id", "name", "is_suspended", "closed_at", "created_at")
    search_fields = ("=id", "name")
    list_filter = ("is_suspended",)


@admin.register(OrganizationMembership)
class OrganizationMembershipAdmin(InspectOnlyAdmin):
    list_display = ("id", "organization_id", "user_id", "role", "created_at")
    search_fields = ("=organization__id", "user__email")
    list_filter = ("role",)


@admin.register(AutomaticTrialEligibility)
class AutomaticTrialEligibilityAdmin(InspectOnlyAdmin):
    def get_queryset(self, request): return super().get_queryset(request).none()
    def has_module_permission(self, request): return False
    def has_view_permission(self, request, obj=None): return False


@admin.register(OrganizationCustomerExport)
class OrganizationCustomerExportAdmin(InspectOnlyAdmin):
    fields = ("organization", "actor", "format", "state", "size_bytes", "created_at", "last_progress_at", "completed_at")
    list_display = ("id", "organization_id", "actor_id", "state", "size_bytes", "last_progress_at")
    search_fields = ("=organization__id", "=id")
    list_filter = ("state",)


@admin.register(PaddleSellerConfiguration)
class PaddleSellerConfigurationAdmin(InspectOnlyAdmin):
    fields = ("environment", "state", "product_id", "price_id", "rotated_at")
    list_display = ("environment", "state", "rotated_at")


@admin.register(Project)
class ProjectAdmin(InspectOnlyAdmin):
    list_display = ("id", "organization_id", "name", "canonical_origin", "access_restricted")
    search_fields = ("=organization__id", "name", "canonical_origin")
    list_filter = ("access_restricted",)


@admin.register(ProjectConfiguration)
class ProjectConfigurationAdmin(InspectOnlyAdmin):
    list_display = ("id", "project_id", "current_step", "source_choice", "revision", "updated_at")
    search_fields = ("=project__id", "project__name", "target_country", "business_goal")
    list_filter = ("current_step", "source_choice")


@admin.register(ProjectMembership)
class ProjectMembershipAdmin(InspectOnlyAdmin):
    list_display = ("id", "project_id", "organization_membership_id")
    search_fields = ("=project__id", "=organization_membership__user__email")


@admin.register(DomainAlias)
class DomainAliasAdmin(InspectOnlyAdmin):
    list_display = ("id", "organization_id", "project_id", "origin")
    search_fields = ("=organization__id", "origin")


@admin.register(ProjectOriginVerification)
class ProjectOriginVerificationAdmin(InspectOnlyAdmin):
    fields = ("organization", "project", "origin", "method", "state", "verified_at", "revoked_at", "created_at", "updated_at")
    list_display = ("id", "organization_id", "project_id", "origin", "method", "state", "verified_at", "revoked_at")
    search_fields = ("=organization__id", "=project__id", "origin")
    list_filter = ("method", "state")


@admin.register(OrganizationInvitation)
class OrganizationInvitationAdmin(InspectOnlyAdmin):
    fields = ("organization", "email", "role", "inviter", "state", "expires_at", "accepted_at", "revoked_at", "expired_at", "created_at")
    list_display = ("id", "organization_id", "email", "role", "state", "expires_at")
    search_fields = ("=organization__id", "email")
    list_filter = ("state", "role")


@admin.register(OwnershipTransfer)
class OwnershipTransferAdmin(InspectOnlyAdmin):
    list_display = ("id", "organization_id", "from_user_id", "to_user_id", "state", "created_at")
    search_fields = ("=organization__id", "from_user__email", "to_user__email")
    list_filter = ("state",)


@admin.register(AuditEvent)
class AuditEventAdmin(InspectOnlyAdmin):
    list_display = ("id", "organization_id", "event_type", "actor_id", "subject_user_id", "created_at")
    search_fields = ("=organization__id", "=project__id", "=request_id", "actor__email")
    list_filter = ("event_type",)


@admin.register(PublicAnalyticsConsentEpoch)
class PublicAnalyticsConsentEpochAdmin(InspectOnlyAdmin):
    fields = ("created_at", "expires_at", "revoked_at")
    list_display = ("created_at", "expires_at", "revoked_at")


@admin.register(PublicAnalyticsObservation)
class PublicAnalyticsObservationAdmin(InspectOnlyAdmin):
    fields = ("event_id", "route_id", "locale", "cta_id", "occurred_at")
    list_display = ("event_id", "route_id", "locale", "cta_id", "occurred_at")



from django import forms as _forms  # noqa: E402

from django.core.exceptions import ValidationError  # noqa: E402

from .legal_policy import publish as _publish_policy  # noqa: E402
from .legal_policy_models import EXPORT_CLASSES, LegalPolicyVersion  # noqa: E402


class LegalPolicyForm(_forms.ModelForm):
    export_inclusions = _forms.MultipleChoiceField(choices=[(name, name) for name in EXPORT_CLASSES], required=False,
        widget=_forms.CheckboxSelectMultiple)

    class Meta:
        model = LegalPolicyVersion
        fields = ("legal_entity_name", "legal_entity_address", "jurisdiction", "legal_contact_email",
                  "privacy_contact_email", "retention_days", "export_inclusions", "organization_closure_enabled",
                  "account_closure_enabled", "legal_hold", "effective_at", "confirmation_reference")


@admin.register(LegalPolicyVersion)
class LegalPolicyVersionAdmin(admin.ModelAdmin):
    """Staff (MFA-gated admin) edit drafts; publishing makes a version immutable and effective at its date."""
    form = LegalPolicyForm
    list_display = ("version", "state", "effective_at", "published_at", "legal_hold")
    actions = ["publish_selected"]

    def get_readonly_fields(self, request, obj=None):
        base = ("version", "state", "created_by", "created_at", "published_by", "published_at")
        return base + LegalPolicyForm.Meta.fields if obj and obj.state == "published" else base

    def has_delete_permission(self, request, obj=None):
        return False

    def save_model(self, request, obj, form, change):
        if not change:
            last = LegalPolicyVersion.objects.order_by("-version").values_list("version", flat=True).first()
            obj.version, obj.created_by = (last or 0) + 1, request.user
        obj.export_inclusions = list(form.cleaned_data.get("export_inclusions") or [])
        obj.save()

    @admin.action(description="Publish selected draft (requires entity, contact, effective date and confirmation reference)")
    def publish_selected(self, request, queryset):
        if not request.user.has_perm("tenancy.change_legalpolicyversion") or queryset.count() != 1:
            self.message_user(request, "Select exactly one draft you may change.", level="error")
            return
        try:
            policy = _publish_policy(policy_id=queryset.get().pk, actor=request.user)
        except ValidationError as error:
            self.message_user(request, "; ".join(error.messages), level="error")
            return
        self.message_user(request, f"Published legal policy version {policy.version}.")


from .consent import publish_consent_policy as _publish_consent  # noqa: E402
from .consent_models import ConsentPolicyVersion  # noqa: E402


@admin.register(ConsentPolicyVersion)
class ConsentPolicyVersionAdmin(admin.ModelAdmin):
    """Staff (MFA-gated admin) edit drafts; publishing makes the consent policy immutable and effective."""
    fields = ("version", "state", "region_defaults", "record_retention_days", "attribution_retention_days",
              "effective_at", "confirmation_reference", "created_by", "created_at", "published_by", "published_at")
    list_display = ("version", "state", "effective_at", "published_at")
    actions = ["publish_selected"]

    def get_readonly_fields(self, request, obj=None):
        base = ("version", "state", "created_by", "created_at", "published_by", "published_at")
        if obj and obj.state == "published":
            return base + ("region_defaults", "record_retention_days", "attribution_retention_days",
                           "effective_at", "confirmation_reference")
        return base

    def has_delete_permission(self, request, obj=None):
        return False

    def save_model(self, request, obj, form, change):
        if not change:
            last = ConsentPolicyVersion.objects.order_by("-version").values_list("version", flat=True).first()
            obj.version, obj.created_by = (last or 0) + 1, request.user
        obj.save()

    @admin.action(description="Publish selected consent policy draft")
    def publish_selected(self, request, queryset):
        if not request.user.has_perm("tenancy.change_consentpolicyversion") or queryset.count() != 1:
            self.message_user(request, "Select exactly one draft you may change.", level="error")
            return
        try:
            policy = _publish_consent(policy_id=queryset.get().pk, actor=request.user)
        except ValidationError as error:
            self.message_user(request, "; ".join(error.messages), level="error")
            return
        self.message_user(request, f"Published consent policy version {policy.version}.")



from .translation_models import TranslationEntry  # noqa: E402
from .translations import mark_reviewed as _mark_translations_reviewed  # noqa: E402


@admin.register(TranslationEntry)
class TranslationEntryAdmin(admin.ModelAdmin):
    """Side-by-side EN/TR review; editing either text returns the entry to draft."""
    list_display = ("surface", "source", "english", "turkish", "state", "reviewer", "reviewed_at")
    list_filter = ("surface", "state")
    search_fields = ("english", "turkish", "source")
    fields = ("surface", "source", "english", "turkish", "state", "reviewer", "reviewed_at")
    readonly_fields = ("surface", "source", "english", "state", "reviewer", "reviewed_at")
    actions = ["mark_reviewed", "return_to_draft"]
    list_per_page = 50

    def has_add_permission(self, request):
        return False  # Entries come from the extracted catalog import.

    def has_delete_permission(self, request, obj=None):
        return False

    @admin.action(description="Mark selected Turkish strings reviewed")
    def mark_reviewed(self, request, queryset):
        if not request.user.has_perm("tenancy.change_translationentry"):
            self.message_user(request, "Review permission required.", level="error")
            return
        self.message_user(request, f"{_mark_translations_reviewed(entries=queryset, reviewer=request.user)} strings marked reviewed.")

    @admin.action(description="Return selected strings to draft")
    def return_to_draft(self, request, queryset):
        if not request.user.has_perm("tenancy.change_translationentry"):
            self.message_user(request, "Review permission required.", level="error")
            return
        count = queryset.update(state="draft", reviewer=None, reviewed_at=None)
        self.message_user(request, f"{count} strings returned to draft.")
