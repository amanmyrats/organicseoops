"""P02-06c accessors: the active published legal policy drives closure switches and retention durations.

Without a published, effective version the existing environment settings remain the only source and closure
stays off unless both are enabled. Draft values are never presented as confirmed.
"""
from datetime import timedelta

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from .legal_policy_models import DRAFT_LABEL, EXPORT_CLASSES, RETENTION_CLASSES, LegalPolicyVersion, draft_retention


def active_policy(now=None):
    now = now or timezone.now()
    return LegalPolicyVersion.objects.filter(state="published", effective_at__lte=now).order_by("-version").first()


def publish(*, policy_id, actor):
    from .models import AuditEvent, AuditEventType
    with transaction.atomic():
        policy = LegalPolicyVersion.objects.select_for_update().get(pk=policy_id)
        if policy.state != "draft":
            raise ValidationError("Only a draft can be published.")
        if (not policy.legal_entity_name or not policy.legal_contact_email or not policy.confirmation_reference
            or policy.effective_at is None):
            raise ValidationError("Record the legal entity, contact, effective date and confirmation reference first.")
        if LegalPolicyVersion.objects.filter(state="published", version__gt=policy.version).exists():
            raise ValidationError("A newer version is already published.")
        policy.state, policy.published_by, policy.published_at = "published", actor, timezone.now()
        policy.save()
        AuditEvent.objects.create(actor=actor, event_type=AuditEventType.LEGAL_POLICY_PUBLISHED,
            details={"version": policy.version, "effective_at": policy.effective_at.isoformat(),
                     "confirmation_reference": policy.confirmation_reference,
                     "closure": policy.organization_closure_enabled, "account_closure": policy.account_closure_enabled,
                     "legal_hold": policy.legal_hold})
        return policy


def organization_closure_enabled():
    policy = active_policy()
    return bool(settings.SELF_SERVICE_CLOSURE_ENABLED and policy and policy.organization_closure_enabled)


def account_closure_enabled():
    policy = active_policy()
    return bool(settings.SELF_SERVICE_ACCOUNT_CLOSURE_ENABLED and policy and policy.account_closure_enabled)


def retention_days(data_class, fallback=None):
    """Published days for one data class, else the reviewed environment fallback (possibly None = unset)."""
    if data_class not in RETENTION_CLASSES:
        raise ValidationError("Unknown retention class.")
    policy = active_policy()
    return policy.retention_days[data_class] if policy else fallback


def legal_hold_active():
    policy = active_policy()
    return bool(policy and policy.legal_hold)


def policy_reference():
    policy = active_policy()
    return f"legal-policy-v{policy.version}" if policy else ""


def public_payload():
    policy = active_policy()
    labels = {name: label for name, (label, *_rest) in RETENTION_CLASSES.items()}
    if policy is None:
        return {"state": "pending_legal_confirmation", "label": DRAFT_LABEL, "version": None,
                "retention_days": draft_retention(), "retention_labels": labels, "export_inclusions": list(EXPORT_CLASSES),
                "organization_closure_enabled": False, "account_closure_enabled": False, "legal_entity": None}
    return {"state": "published", "label": None, "version": policy.version, "effective_at": policy.effective_at.isoformat(),
            "published_at": policy.published_at.isoformat(), "retention_days": policy.retention_days,
            "retention_labels": labels, "export_inclusions": policy.export_inclusions,
            "organization_closure_enabled": organization_closure_enabled(),
            "account_closure_enabled": account_closure_enabled(),
            "legal_entity": {"name": policy.legal_entity_name, "address": policy.legal_entity_address,
                             "jurisdiction": policy.jurisdiction, "legal_contact_email": policy.legal_contact_email,
                             "privacy_contact_email": policy.privacy_contact_email or None}}


def backup_expiry_bound(completed_at):
    return completed_at + timedelta(days=retention_days("backups", 35))


ALWAYS_EXPORTED = frozenset({"tenancy.Organization", "tenancy.OrganizationMembership", "tenancy.Project"})
PROJECT_MODELS = frozenset({"tenancy.ProjectMembership", "tenancy.DomainAlias", "tenancy.ProjectOriginVerification"})
JOB_MODELS = frozenset({"jobs.JobRun", "jobs.JobStep", "jobs.JobCancellation"})


def export_class(label):
    """Map a customer model to the published export-inclusion class; None means always exported."""
    app, model = label.split(".", 1)
    if label in ALWAYS_EXPORTED:
        return None
    if label in PROJECT_MODELS:
        return "projects"
    if app == "jobs":
        return "content" if model.startswith("Content") else "jobs" if label in JOB_MODELS else "findings"
    if app == "integrations":
        return "integrations_metadata"
    if app == "publishing":
        return "publications"
    return "configuration"


def included_export_classes():
    """The published inclusion list, or None (everything current) while no policy is published."""
    policy = active_policy()
    return set(policy.export_inclusions) if policy else None
