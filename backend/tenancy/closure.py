"""Atomic local shutdown; provider revocation and data deletion remain resumable."""
from datetime import timedelta

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone

from integrations.models import BingWebmasterGrant, BingWebmasterIntent, RepositoryConsent, RepositoryGrant, YandexOAuthGrant, YandexOAuthIntent, BusinessProfileOAuthGrant, BusinessProfileOAuthIntent, GA4OAuthGrant, GoogleOAuthGrant, IntegrationConnection
from jobs.models import (JobCancellation, JobRun, JobSchedule, JobStatus,
                         ProjectReportLiveShare, ProjectReportShare, RankTrackingCampaign, UsageReservation)
from providers.models import AIProviderAccount, AIProviderSecret, OrganizationPerformanceKey

from .models import (AuditEvent, AuditEventType, InvitationState, MembershipRole,
                     Organization, OrganizationBillingCancellation, OrganizationDeletionRun, OrganizationInvitation,
                     OrganizationMembership, PaddleCheckoutAttempt, PaddleStatus, PaddleSubscription)
from .services import Action, _recent_authentication, require_organization_action


def close_organization_locally(*, organization, actor, request, request_id=""):
    """Disable all owned access/work before any external cancellation attempt."""
    _recent_authentication(request, actor)
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=organization.pk)
        if organization.closed_at is not None:
            if not get_user_model().objects.filter(pk=actor.pk, is_active=True).exists() or not (
                OrganizationMembership.objects.filter(organization=organization, user=actor,
                                                      role=MembershipRole.OWNER).exists()
            ):
                raise PermissionDenied
            return organization
        require_organization_action(organization=organization, user=actor, action=Action.ORGANIZATION_SETTINGS)
        if OrganizationDeletionRun.objects.filter(organization=organization).exists():
            raise ValidationError("Retention deletion is already underway; do not change its source.")
        subscription = PaddleSubscription.objects.select_for_update().filter(organization=organization).first()
        if subscription:
            if subscription.verified_at is None or (
                subscription.status == PaddleStatus.CANCELED and subscription.canceled_at is None
            ):
                raise ValidationError("Reconcile the linked provider subscription before closing.")
            if subscription.status != PaddleStatus.CANCELED:
                attempt = OrganizationBillingCancellation.objects.select_for_update().filter(
                    organization=organization, subscription=subscription, state=OrganizationBillingCancellation.State.RESERVED,
                    environment=subscription.environment, customer_id=subscription.customer_id,
                    provider_subscription_id=subscription.subscription_id).first()
                if attempt is None:
                    raise ValidationError("Prepare a durable current-subscription cancellation first.")
        attempts = PaddleCheckoutAttempt.objects.filter(organization=organization)
        if attempts.filter(Q(state__in=[PaddleCheckoutAttempt.State.SENDING, PaddleCheckoutAttempt.State.UNKNOWN])
            | Q(state=PaddleCheckoutAttempt.State.READY, paid_verified_at__isnull=True)).exists():
            raise ValidationError("Reconcile in-flight checkout before closing.")
        paid_checkouts = attempts.filter(state=PaddleCheckoutAttempt.State.READY, paid_verified_at__isnull=False)
        if paid_checkouts.exists() and (subscription is None or paid_checkouts.exclude(
            environment=subscription.environment, paid_customer_id=subscription.customer_id,
            paid_subscription_id=subscription.subscription_id).exists()):
            raise ValidationError("Reconcile paid checkout with the current subscription before closing.")
        if RepositoryConsent.objects.filter(organization=organization, status="consumed", repositorygrant__isnull=True,
                user_reported_revoked_at__isnull=True).exists():
            raise ValidationError("Resolve the unknown repository authorization in the project before closing.")
        if YandexOAuthGrant.objects.filter(organization=organization, refresh_started_at__isnull=False).exists():
            raise ValidationError("Resolve unknown Yandex token refreshes in the project before closing.")
        if YandexOAuthIntent.objects.filter(organization=organization, status="consumed",
                yandexoauthgrant__isnull=True, user_reported_revoked_at__isnull=True).exists():
            raise ValidationError("Resolve unknown Yandex token exchanges in the project before closing.")
        if BingWebmasterGrant.objects.filter(organization=organization, refresh_started_at__isnull=False).exists():
            raise ValidationError("Resolve unknown Bing token refreshes in the project before closing.")
        if BingWebmasterIntent.objects.filter(organization=organization, status="consumed",
                bingwebmastergrant__isnull=True, user_reported_revoked_at__isnull=True).exists():
            raise ValidationError("Resolve unknown Bing token exchanges in the project before closing.")
        from publishing.models import WordPressPublication
        if WordPressPublication.objects.filter(organization=organization, state="sending").exists():
            raise ValidationError("Wait for the in-flight WordPress publication to finish before closing.")
        from publishing.meta_models import SocialSchedule
        if SocialSchedule.objects.filter(organization=organization, state="sending").exists():
            raise ValidationError("Wait for the in-flight Meta schedule request to finish before closing.")
        from publishing.site_api_models import SiteApiPublication
        if SiteApiPublication.objects.filter(organization=organization, state="sending").exists():
            raise ValidationError("Wait for the in-flight website draft request to finish before closing.")
        from jobs.send_to_delivery import close_organization_deliveries
        from jobs.send_to_models import SendToDelivery
        if SendToDelivery.objects.filter(project__organization=organization, state="sending").exists():
            raise ValidationError("Wait for the in-flight webhook delivery to finish before closing.")
        close_organization_deliveries(organization)
        from jobs.report_delivery import close_organization_report_emails
        from jobs.report_delivery_models import ProjectReportEmailDelivery
        if ProjectReportEmailDelivery.objects.filter(project__organization=organization, state="sending").exists():
            raise ValidationError("Wait for the in-flight report email to finish before closing.")
        close_organization_report_emails(organization)
        from jobs.report_schedule import close_organization_report_schedules
        close_organization_report_schedules(organization)  # C10.3d: never resumes after a reopening
        now = timezone.now()
        PaddleCheckoutAttempt.objects.filter(organization=organization,
            state=PaddleCheckoutAttempt.State.RESERVED).update(state=PaddleCheckoutAttempt.State.REJECTED)
        queued = JobRun.objects.filter(organization=organization, status=JobStatus.QUEUED)
        queued_ids = list(queued.values_list("pk", flat=True))
        queued.update(status=JobStatus.CANCELLED, error_category="organization_closed", updated_at=now)
        UsageReservation.objects.filter(organization=organization, job_id__in=queued_ids,
            state=UsageReservation.State.RESERVED).update(state=UsageReservation.State.RELEASED, settled_at=now)
        running = JobRun.objects.filter(organization=organization,
            status__in=[JobStatus.RUNNING, JobStatus.WAITING_PROVIDER]).exclude(cancellation__isnull=False)
        JobCancellation.objects.bulk_create([JobCancellation(job_id=pk, requested_by=actor)
            for pk in running.values_list("pk", flat=True)])
        schedules = JobSchedule.objects.filter(organization=organization, enabled=True).update(
            enabled=False, next_run_at=None, last_error_category="organization_closed")
        # A reopened organization never resumes paid rank tracking on the old acknowledgement.
        RankTrackingCampaign.objects.filter(project__organization=organization, enabled=True).update(
            enabled=False, next_run_at=None, stop_reason="organization_closed", updated_at=now)
        shares =ProjectReportShare.objects.filter(project__organization=organization, revoked_at__isnull=True).update(
            revoked_at=now)
        shares += ProjectReportLiveShare.objects.filter(project__organization=organization,
                                                        revoked_at__isnull=True).update(revoked_at=now)  # C10.2c
        from jobs.models import BotLogIngestCredential  # C15.1c1: pushed bot logs stop at closure
        BotLogIngestCredential.objects.filter(project__organization=organization, revoked_at__isnull=True).update(
            revoked_at=now, revoked_by=actor)
        from jobs.models import ProjectReadToken  # C26.1a: the read API stops at closure
        ProjectReadToken.objects.filter(project__organization=organization, revoked_at__isnull=True).update(
            revoked_at=now, revoked_by=actor)
        connections =IntegrationConnection.objects.filter(project__organization=organization).exclude(
            state=IntegrationConnection.State.DISCONNECTED).update(
                state=IntegrationConnection.State.DISCONNECTED, updated_at=now)
        BusinessProfileOAuthIntent.objects.filter(organization=organization, status="pending").update(status="denied", used_at=now)
        YandexOAuthIntent.objects.filter(organization=organization, status="pending").update(status="denied", used_at=now, encrypted_verifier="")
        BingWebmasterIntent.objects.filter(organization=organization, status="pending").update(status="denied", used_at=now)
        # Bing has no remote revocation endpoint: credentials are deleted locally at closure.
        from integrations.bing_auth import delete_organization_credentials as delete_bing_credentials
        delete_bing_credentials(organization, kind="bing_webmaster_deleted_at_closure")
        # No network inside closure: WordPress application passwords are deleted locally; the customer removes them in WordPress.
        from publishing.wordpress import delete_organization_connections as delete_wordpress_connections
        delete_wordpress_connections(organization, evidence="closed_local_delete_only")
        # Meta tokens are deleted locally; posts already scheduled at Meta stay there until the customer removes them.
        from publishing.meta import delete_organization_connections as delete_meta_connections
        from publishing.meta_models import MetaIntent
        MetaIntent.objects.filter(organization=organization, status="pending").update(status="denied", used_at=now)
        delete_meta_connections(organization, evidence="closed_local_delete_only")
        # Staff-assigned website connectors stop serving the organization; queued drafts are cancelled.
        from publishing.site_api import revoke_organization_assignments
        revoke_organization_assignments(organization, reason="organization_closed")
        RepositoryConsent.objects.filter(organization=organization, status="pending").update(status="denied", used_at=now, encrypted_verifier="")
        for model in (GoogleOAuthGrant, GA4OAuthGrant, BusinessProfileOAuthGrant, YandexOAuthGrant, RepositoryGrant):
            model.objects.filter(organization=organization).exclude(state__in=[
                model.State.REVOCATION_PENDING, model.State.REVOKED]).update(
                    state=model.State.REVOCATION_PENDING, revision=F("revision") + 1, updated_at=now)
        provider_accounts = AIProviderAccount.objects.filter(organization=organization).exclude(
            state=AIProviderAccount.State.REVOKED)
        AIProviderSecret.objects.filter(account__in=provider_accounts).delete()
        provider_accounts.update(state=AIProviderAccount.State.REVOKED, revoked_at=now, updated_at=now)
        OrganizationPerformanceKey.objects.filter(organization=organization).update(
            state=OrganizationPerformanceKey.State.REVOKED, encrypted_secret="", rotated_at=now)
        invitations = OrganizationInvitation.objects.filter(organization=organization,
            state=InvitationState.PENDING).update(state=InvitationState.REVOKED, revoked_at=now)
        organization.is_suspended = True
        organization.closed_at = now
        organization.save(update_fields=["is_suspended", "closed_at", "updated_at"])
        AuditEvent.objects.create(organization=organization, actor=actor,
            event_type=AuditEventType.ORGANIZATION_CLOSED, request_id=request_id,
            details={"queued_jobs_cancelled": len(queued_ids), "schedules_disabled": schedules,
                     "live_shares_revoked": shares, "connections_disabled": connections,
                     "invitations_revoked": invitations, "active_data_delete_by": (now + timedelta(days=30)).isoformat(),
                     "provider_cancellation": "pending" if subscription and subscription.status != PaddleStatus.CANCELED
                                              else "not_required"})
        return organization
