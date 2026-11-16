"""Derivable acquisition-v1 milestones from retained authoritative records."""
from django.contrib.auth import get_user_model
from integrations.models import ImportRun
from jobs.models import ActionReview, FirstAuditValueAcknowledgment

from .models import AuditEventType, OrganizationTrial, PaddleCheckoutLinkReceipt, PaddleFirstActiveObservation


def acquisition_milestones():
    user = get_user_model()
    trial = OrganizationTrial.objects.filter(started_at__isnull=False).filter(
        organization__audit_events__event_type__in=[AuditEventType.TRIAL_GRANTED, AuditEventType.TRIAL_APPROVED]
    ).distinct()
    imported = ImportRun.objects.filter(status=ImportRun.Status.SUCCEEDED, rows_imported__gt=0,
                                         job__status="succeeded").values("project__organization_id").distinct()
    accepted = ActionReview.objects.filter(state=ActionReview.State.ACCEPTED).order_by().values("project__organization_id").distinct()
    counts = {
        "registration_succeeded": ("user", user.objects.filter(registration_origin=user.RegistrationOrigin.SELF_SERVICE).count()),
        "email_verified": ("user", user.objects.filter(first_email_verified_at__isnull=False).count()),
        "trial_activated": ("organization", trial.count()),
        "first_import_succeeded": ("organization", imported.count()),
        "first_audit_succeeded": ("organization", FirstAuditValueAcknowledgment.objects.count()),
        "first_action_accepted": ("organization", accepted.count()),
        "checkout_initiated": ("checkout_attempt", PaddleCheckoutLinkReceipt.objects.count()),
        "paid_activation_confirmed": ("organization", PaddleFirstActiveObservation.objects.count()),
    }
    unavailable = ("public_page_view", "public_cta_selected")
    milestones = {event: {"grain": grain, "count": count, "state": "derivable"}
                  for event, (grain, count) in counts.items()}
    milestones.update({event: {"count": None, "state": "unavailable"} for event in unavailable})
    from .consent import attribution_breakdown
    registered = user.objects.filter(registration_origin=user.RegistrationOrigin.SELF_SERVICE)
    owners = user.objects.filter(organization_memberships__role="owner").distinct()
    attribution = [  # P3A-11aa: consented first touch only; everything else stays explicitly unknown.
        attribution_breakdown(registered, "registration_succeeded"),
        attribution_breakdown(registered.filter(first_email_verified_at__isnull=False), "email_verified"),
        attribution_breakdown(registered.filter(pk__in=owners.filter(
            organization_memberships__organization__paddle_checkout_attempts__isnull=False).values("pk")), "checkout_initiated"),
    ]
    return {"dictionary_version": "acquisition-v1", "basis": "current_retained_operational_records",
            "funnel_rates_available": False, "milestones": milestones, "attribution": attribution,
            "attribution_basis": "consented_first_party_first_touch_self_payment_and_identity_referrals_excluded"}
